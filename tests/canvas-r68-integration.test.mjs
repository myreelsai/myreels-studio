import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyCanvas, deleteCanvas } from '../lib/canvas/actions/canvas-admin.js';
import { shareCanvas } from '../lib/canvas/actions/share.js';
import { run, applyResult, runStatus, connectorResultSpacing } from '../lib/canvas/actions/generate.js';
import { createCanvasJobWatcher } from '../lib/canvas/runtime/job-watcher.js';
import { createSubject, buildSubjectSourceConnector } from '../lib/canvas/actions/subject.js';
import { archiveFolderTargetWarning } from '../lib/canvas/actions/archive.js';
import { videoStory } from '../lib/canvas/actions/video-story.js';
import { tools as listToolsAction } from '../lib/canvas/actions/read.js';
import { getAction, listActions } from '../lib/canvas/registry.js';
import { writeJob, readJob } from '../lib/canvas/store/job-store.js';

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
const clone = (v) => JSON.parse(JSON.stringify(v));

async function startMock() {
  const state = {
    projects: new Map(), bindings: [], shares: [], nextProjectId: 9001, failBind: false, requests: [],
    tool: {
      id: 'mock-tool', name: 'Mock Image', slug: 'mock-image', serviceId: 'svc-mock',
      userInputSchema: {
        model: { type: 'select', label: '模式', default: 'img2vid', options: [{ value: 'img2vid', label: '图生视频' }, { value: 'txt2img', label: '文生图' }] },
        prompt: { type: 'string', label: '提示词' },
        n: { type: 'select', label: '数量', default: 1, options: [{ value: 1, label: '1 张' }, { value: 2, label: '2 张' }, { value: 3, label: '3 张' }] },
        first_frame: { type: 'image', label: '首帧', showWhen: { field: 'model', value: 'img2vid' } },
        images: { type: 'images', label: '参考图', maxFiles: 2, showWhen: { field: 'model', value: 'img2vid' } },
        videos: { type: 'videos', label: '参考视频', showWhen: { field: 'model', value: 'vidref' } },
      },
    },
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock.local');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    const path = url.pathname.replace(/^\/api\/v1/, '');
    let m;
    if (req.method === 'GET' && (m = path.match(/^\/canvas\/projects\/(\d+)$/))) {
      const p = state.projects.get(Number(m[1]));
      return p ? json(res, 200, { success: true, data: clone(p) }) : json(res, 404, { success: false, message: 'project not found' });
    }
    if (req.method === 'POST' && path === '/canvas/projects') {
      const id = state.nextProjectId++;
      const rev = Number(body.contentRevision) || Date.now();
      const p = { id, name: body.name, canvas_data: clone(body.canvas_data), content_revision: rev, contentRevision: rev };
      state.projects.set(id, p);
      return json(res, 200, { success: true, data: { id, ...p } });
    }
    if (req.method === 'PUT' && path === '/canvas/projects') {
      const id = Number(body.id);
      const p = state.projects.get(id);
      if (!p) return json(res, 404, { success: false, message: 'project not found' });
      const rev = Number(p.content_revision || 0) + 1;
      p.canvas_data = clone(body.canvas_data);
      p.content_revision = rev; p.contentRevision = rev;
      if (body.name !== undefined && !body.canvas_data) p.name = body.name;
      return json(res, 200, { success: true, data: clone(p) });
    }
    if (req.method === 'DELETE' && (m = path.match(/^\/canvas\/projects\/(\d+)$/))) {
      state.projects.delete(Number(m[1]));
      return json(res, 200, { success: true, data: null });
    }
    if (req.method === 'GET' && path === '/canvas/project-group-bindings') {
      return json(res, 200, { success: true, data: { items: state.bindings } });
    }
    if (req.method === 'POST' && path === '/canvas/project-group-bindings') {
      if (state.failBind) return json(res, 500, { success: false, message: 'bind failed' });
      const b = { id: state.bindings.length + 1, canvas_project_id: Number(body.canvasProjectId), canvas_project_group_id: Number(body.canvasProjectGroupId), binding_role: body.bindingRole, metadata: body.metadata || {} };
      state.bindings.push(b);
      return json(res, 200, { success: true, data: b });
    }
    if (req.method === 'GET' && /^\/tools$/.test(path)) return json(res, 200, { success: true, data: [] });
    if (req.method === 'GET' && path === `/tools/${state.tool.id}`) return json(res, 200, { success: true, data: state.tool });
    if (req.method === 'GET' && path === '/tools/pr-85a9369b') {
      return json(res, 200, { success: true, data: { id: 'pr-85a9369b', name: 'Kling 主体・音色', slug: 'kling-element', serviceId: 'svc-mock', userInputSchema: {} } });
    }
    if (req.method === 'POST' && path === '/tools/pr-85a9369b/estimate-cost') return json(res, 200, { success: true, data: { estimatedCost: 1 } });
    if (req.method === 'GET' && path === '/tools/pr-7f28d374') {
      return json(res, 200, { success: true, data: {
        id: 'pr-7f28d374', name: '实用工具', slug: 'pr-7f28d374', serviceId: 'svc-mock',
        userInputSchema: {
          model: { type: 'select', default: 'video-extract-audio', options: [
            { value: 'video-extract-audio', label: '视频提取音频', outputType: 'audio', requiresFiles: ['video_file'] },
            { value: 'video-to-subtitle', label: '视频生成字幕', outputType: 'subtitle', requiresFiles: ['video_file'] },
          ] },
          video_file: { type: 'video', required: true, maxFiles: 1 },
        },
      } });
    }
    if (req.method === 'POST' && path === '/tools/pr-7f28d374/estimate-cost') return json(res, 200, { success: true, data: { estimatedCost: 11 } });
    if (req.method === 'GET' && path === '/tools/pr-7133bb81') {
      return json(res, 200, { success: true, data: {
        id: 'pr-7133bb81', name: '视频解析', slug: 'pr-7133bb81', modelName: 'video-analysis', serviceId: 'svc-mock',
        userInputSchema: {
          job_id: { type: 'string' }, video_url: { type: 'video', required: true, maxFiles: 1 },
          output_language: { type: 'select', default: 'en', options: [{ value: 'zh' }, { value: 'en' }, { value: 'ja' }] },
          source_video_node_id: { type: 'string' },
        },
      } });
    }
    if (req.method === 'POST' && path === '/tools/pr-7133bb81/estimate-cost') return json(res, 200, { success: true, data: { estimatedCost: 11 } });
    if (req.method === 'GET' && path === '/tools/pr-d74dd271') {
      return json(res, 200, { success: true, data: {
        id: 'pr-d74dd271', name: '视频剧本', slug: 'pr-d74dd271', modelName: 'video-storyboard', serviceId: 'svc-mock',
        userInputSchema: {
          style: { type: 'string' }, input_type: { type: 'select', default: 'auto', options: [{ value: 'auto' }, { value: 'idea' }, { value: 'outline' }, { value: 'full_script' }] },
          story_title: { type: 'string', required: true }, story_summary: { type: 'string', required: true },
          output_language: { type: 'select', default: 'en', options: [{ value: 'zh' }, { value: 'en' }, { value: 'ja' }] },
          target_duration_seconds: { type: 'slider', default: 20 }, source_video_node_id: { type: 'string' }, job_id: { type: 'string' },
        },
      } });
    }
    if (req.method === 'POST' && path === '/tools/pr-d74dd271/estimate-cost') return json(res, 200, { success: true, data: { estimatedCost: 11 } });
    if (req.method === 'GET' && path === '/tools/pr-90ecd058') {
      return json(res, 200, { success: true, data: {
        id: 'pr-90ecd058', name: '火山视频画质增强', slug: 'pr-90ecd058', modelName: 'volcengine-aimediakit-enhance-video', serviceId: 'svc-mock',
        userInputSchema: {
          fps: { type: 'number', required: false },
          scene: { type: 'select', default: 'common', clearWhenHidden: true, showWhen: { field: 'tool_version', value: 'standard', operator: 'equals' }, options: [{ value: 'common' }, { value: 'ugc' }] },
          video_url: { type: 'video', required: true, maxFiles: 1 },
          resolution: { type: 'select', default: '1080p', clearWhenHidden: true, showWhen: { field: 'resolution_mode', value: 'preset', operator: 'equals' }, options: [{ value: '1080p' }, { value: '2k' }] },
          tool_version: { type: 'select', default: 'standard', options: [{ value: 'standard' }, { value: 'professional' }] },
          bitrate_level: { type: 'select', default: 'medium', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }] },
          resolution_mode: { type: 'select', default: 'preset', options: [{ value: 'preset' }, { value: 'short_edge' }, { value: 'none' }] },
          resolution_limit: { type: 'number', clearWhenHidden: true, showWhen: { field: 'resolution_mode', value: 'short_edge', operator: 'equals' } },
        },
      } });
    }
    if (req.method === 'POST' && path === '/tools/pr-90ecd058/estimate-cost') {
      const duration = Number(body.userInput?.video_url_duration);
      return json(res, 200, { success: true, data: { estimatedCost: duration > 0 ? duration * 10 : 195 } });
    }
    if (req.method === 'GET' && path === '/tools/volcengine-video-subtitle-removal') {
      return json(res, 200, { success: true, data: {
        id: 'volcengine-video-subtitle-removal', name: '火山视频字幕擦除', slug: 'volcengine-video-subtitle-removal', modelName: '{{model}}', serviceId: 'svc-mock',
        userInputSchema: {
          model: { type: 'select', required: true, default: 'volcengine-aimediakit-erase-video-subtitle', options: [{ value: 'volcengine-aimediakit-erase-video-subtitle' }, { value: 'volcengine-aimediakit-erase-video-subtitle-pro' }] },
          video_url: { type: 'video', required: true, maxFiles: 1 },
        },
      } });
    }
    if (req.method === 'POST' && path === '/tools/volcengine-video-subtitle-removal/estimate-cost') {
      const duration = Number(body.userInput?.duration);
      return json(res, 200, { success: true, data: { estimatedCost: duration > 0 ? duration * 3 : 13 } });
    }
    if (req.method === 'POST' && path === `/tools/${state.tool.id}/estimate-cost`) {
      return json(res, 200, { success: true, data: { estimatedCost: 2 * (Number(body.userInput?.n) || 1) } });
    }
    if (req.method === 'GET' && path === '/users/lookup') {
      if (url.searchParams.get('email') === 'friend@example.com') return json(res, 200, { success: true, data: { id: 42, display_name: '好友' } });
      return json(res, 404, { success: false, message: 'not found' });
    }
    if (req.method === 'GET' && path === '/canvas/project-shares') {
      return json(res, 200, { success: true, data: { shares: state.shares, share_count: state.shares.length, max_share_count: 5 } });
    }
    if (req.method === 'POST' && path === '/canvas/project-shares') {
      const s = {
        id: 77, share_id: 77, share_token: 'tok-77', share_url: 'https://www.myreels.tv/share/canvas/tok-77', share_path: '/share/canvas/tok-77',
        source_project_id: body.project_id, source_canvas_name: state.projects.get(Number(body.project_id))?.name || '', share_title: body.share_title,
        share_description: body.share_description, status: 'processing', expires_at: '2026-12-31T00:00:00.000Z', recipient_user_ids: body.recipient_user_ids,
        recipients: [{ user_id: 42, display_name: '好友' }], copied_file_count: 3,
      };
      state.shares.push(s);
      return json(res, 200, { success: true, data: clone(s) });
    }
    if (req.method === 'PUT' && (m = path.match(/^\/canvas\/project-shares\/(\d+)\/status$/))) {
      const s = state.shares.find((x) => Number(x.id) === Number(m[1]));
      if (s) s.status = body.status;
      return json(res, 200, { success: true, data: { shareId: Number(m[1]), status: body.status } });
    }
    if (req.method === 'GET' && (m = path.match(/^\/canvas\/project-shares\/(\d+)\/status$/))) {
      return json(res, 200, { success: true, data: { share: { shareId: Number(m[1]), status: 'active', copiedFileCount: 3 } } });
    }
    if (req.method === 'GET' && path === '/tasks/external/task-batch-1') {
      return json(res, 200, { success: true, data: { status: 'completed', resultUrls: [
        { url: 'https://cdn.test/a.png', fileName: 'a.png' }, { url: 'https://cdn.test/b.png', fileName: 'b.png' }, { url: 'https://cdn.test/c.png', fileName: 'c.png' },
      ] } });
    }
    if (req.method === 'POST' && path === '/tasks') {
      return json(res, 200, { success: true, data: { taskId: 'task-run-1', status: 'queued', progress: 0 } });
    }
    if (req.method === 'GET' && path === '/tasks/external/task-run-1') {
      return json(res, 200, { success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/captions.srt', fileName: 'captions.srt', fileId: 7002 }] } });
    }
    if (req.method === 'GET' && path === '/tasks/task-run-1/files') return json(res, 200, { success: true, data: { fileArtifacts: [] } });
    if (req.method === 'GET' && path === '/user-files/download/7002') {
      return json(res, 200, { success: true, data: { url: `http://${req.headers.host}/captions.srt` } });
    }
    if (req.method === 'GET' && path === '/captions.srt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('1\n00:00:00,000 --> 00:00:01,000\nhello\n');
    }
    if (req.method === 'GET' && path === '/tasks/task-batch-1/files') return json(res, 200, { success: true, data: { fileArtifacts: [] } });
    if (req.method === 'GET' && path === '/tasks/external/task-story-1') {
      return json(res, 200, { success: true, isCompleted: true, data: { status: 'completed', resultData: JSON.stringify({
        storyTitle: '地铁奇遇', storySummary: '末日地铁中的发现', style: '电影感', targetDurationSeconds: 20, output_language: 'zh',
        rows: [
          { shot_number: 1, start_time: 0, end_time: 4, visual_description: '废墟地铁站', image_generation_prompt: '地铁站画面', video_motion_prompt: '缓慢推进', url: 'https://cdn.test/f1.jpg' },
          { shot_number: 2, start_time: 4, end_time: 8, visual_description: '微光植物', image_generation_prompt: '微光植物特写', keyframeUrl: 'https://cdn.test/f2.jpg' },
        ],
      }) } });
    }
    if (req.method === 'GET' && path === '/tasks/task-story-1/files') return json(res, 200, { success: true, data: { fileArtifacts: [] } });
    if (req.method === 'GET' && path === '/tasks/external/task-story-pending') {
      return json(res, 200, { success: true, data: { status: 'processing', progress: 40 } });
    }
    if (req.method === 'GET' && path === '/tasks/external/task-story-failed') {
      return json(res, 200, { success: true, data: { status: 'failed', errorMessage: 'story task failed' } });
    }
    if (req.method === 'GET' && path === '/tasks/task-story-failed') {
      return json(res, 200, { success: true, data: { errorMessage: 'story task failed' } });
    }
    if (req.method === 'GET' && path === '/tasks/external/task-story-detail') {
      return json(res, 200, { success: true, data: { status: 'completed' } });
    }
    if (req.method === 'GET' && path === '/tasks/task-story-detail') {
      return json(res, 200, { success: true, data: { status: 'completed', resultData: {
        storyTitle: '详情故事', storySummary: '来自任务详情', style: '写实',
        rows: [
          { shot_number: 1, start_time: '0', end_time: '3', visual_description: '详情首镜', image_generation_prompt: '详情图片提示词', video_motion_prompt: '详情视频提示词', frame_url: 'https://cdn.test/d1.jpg' },
        ],
      } } });
    }
    if (req.method === 'GET' && path === '/tasks/task-story-detail/files') return json(res, 200, { success: true, data: { fileArtifacts: [] } });
    if (req.method === 'GET' && path === '/tasks/external/task-story-empty') {
      return json(res, 200, { success: true, data: { status: 'completed', resultData: { rows: [] } } });
    }
    if (req.method === 'GET' && path === '/tasks/task-story-empty/files') return json(res, 200, { success: true, data: { fileArtifacts: [] } });
    if (req.method === 'GET' && path === '/tasks/external/task-video-1') {
      return json(res, 200, { success: true, data: { status: 'completed', resultUrls: [{ url: 'https://cdn.test/enhanced.mp4', fileName: 'enhanced.mp4', fileId: 7001 }] } });
    }
    if (req.method === 'GET' && path === '/tasks/task-video-1/files') return json(res, 200, { success: true, data: { fileArtifacts: [] } });
    if (req.method === 'GET' && path === '/tasks/external/task-stale-video') {
      return json(res, 200, { success: true, isCompleted: false, webhookStatus: 'pending', data: { status: 'processing', progress: 0, resultUrls: [] } });
    }
    if (req.method === 'GET' && path === '/tasks/task-stale-video') {
      return json(res, 200, { success: true, data: { id: 'task-stale-video', status: 'completed', progress: 100, resultUrls: [{ url: 'https://cdn.test/auto-applied.mp4', fileId: 7777 }], estimatedCost: 1.2, actualCost: 1.23 } });
    }
    if (req.method === 'GET' && path === '/tasks/task-stale-video/files') return json(res, 200, { success: true, data: { fileArtifacts: [] } });
    if (req.method === 'GET' && path === '/tasks/external/task-auto-fail') {
      return json(res, 200, { success: true, isCompleted: false, webhookStatus: 'pending', data: { status: 'processing', progress: 0, resultUrls: [] } });
    }
    if (req.method === 'GET' && path === '/tasks/task-auto-fail') {
      return json(res, 200, { success: true, data: { id: 'task-auto-fail', status: 'failed', progress: 50, errorMessage: 'upstream boom', errorCode: 'E_UP', estimatedCost: 1, actualCost: 0 } });
    }
    return json(res, 404, { success: false, message: `unmocked ${req.method} ${path}` });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

function makeCtx(mock, root, configOverride = {}) {
  const deps = {
    getConfig: () => ({
      requestTimeoutMs: 5000, realtimeEnabled: false, writeEnabled: true, lockRetries: 1,
      // Existing integration tests exercise the preserved video-story implementation; production
      // default is false (feature disabled for users). Disabled-surface tests override this.
      videoStoryFeaturesEnabled: true, ...configOverride,
    }),
    getApiBase: () => mock.base, getPublicApiKey: () => 'test-key', getAuthToken: async () => 'test-token',
    getCanvasRoot: () => root, getAuthStatus: () => ({ ownerKey: 'owner-1' }), readRunContext: () => null,
    now: () => new Date().toISOString(), assertRunVisible: () => true, withAgentContext: (e, fn) => fn(), logger: () => {},
  };
  return (params = {}, extra = {}) => ({ deps, params: { allowRestFallback: true, ...params }, action: 'test', canvasId: 0, elementId: '', runId: '', runContext: null, ...extra });
}

test('R68 集成：copy_canvas 真实同组复制、绑定失败回滚；delete_canvas 两步确认只删画布', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r68-'));
  try {
    const sourceDoc = { version: 1, elements: [{ id: 'image_a', type: 'image', position: { x: 10, y: 20 }, size: { width: 512, height: 512 }, zIndex: 1, src: 'https://cdn.test/a.png' }], zoom: 25, panOffset: { x: 0, y: 0 }, canvasName: '源画布' };
    mock.state.projects.set(101, { id: 101, name: '源画布', canvas_data: clone(sourceDoc), content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 101, canvas_project_group_id: 5, binding_role: 'project_canvas' });
    const ctx = makeCtx(mock, root);

    const dry = await copyCanvas(ctx({ canvasId: 101, dryRun: true }));
    assert.equal(dry.dryRun, true); assert.equal(dry.targetGroupId, 5); assert.equal(dry.wouldCreate, true);
    assert.equal(mock.state.projects.size, 1);

    const copied = await copyCanvas(ctx({ canvasId: 101, name: '源画布 副本' }));
    assert.equal(copied.created, true); assert.equal(copied.groupId, 5); assert.equal(copied.elementCount, 1);
    const newProject = mock.state.projects.get(copied.canvasId);
    assert.equal(newProject.name, '源画布 副本');
    assert.equal(newProject.canvas_data.canvasName, '源画布 副本');
    assert.equal(newProject.canvas_data.elements.length, 1);
    assert.ok(mock.state.bindings.some((b) => Number(b.canvas_project_id) === copied.canvasId && Number(b.canvas_project_group_id) === 5 && b.binding_role === 'member'));

    mock.state.failBind = true;
    const sizeBefore = mock.state.projects.size;
    await assert.rejects(() => copyCanvas(ctx({ canvasId: 101, name: '会失败的副本' })), /回滚删除|绑定/);
    assert.equal(mock.state.projects.size, sizeBefore);
    mock.state.failBind = false;

    await assert.rejects(() => deleteCanvas(ctx({ canvasId: 101 })), (err) => err.code === 10 && !!err.extra?.confirmToken);
    assert.ok(mock.state.projects.has(101));
    const previewErr = await deleteCanvas(ctx({ canvasId: 101 })).catch((e) => e);
    const token = previewErr.extra.confirmToken;
    const del = await deleteCanvas(ctx({ canvasId: 101, confirm: true, confirmToken: token }));
    assert.equal(del.deleted, true);
    assert.equal(mock.state.projects.has(101), false);
    await assert.rejects(() => deleteCanvas(ctx({ canvasId: 101, confirm: true, confirmToken: token })), /不存在|404/);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R68 集成：share_canvas 创建（邮箱查人→确认→POST）、列表、状态、撤销', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r68-share-'));
  try {
    mock.state.projects.set(101, { id: 101, name: '源画布', canvas_data: { version: 1, elements: [], canvasName: '源画布' }, content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 101, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);
    const baseParams = { op: 'create', canvasId: 101, recipientEmails: ['friend@example.com'], title: '分享测试' };
    const preview = await shareCanvas(ctx(baseParams)).catch((e) => e);
    assert.equal(preview.code, 10);
    assert.equal(preview.extra.recipients[0].id, 42);
    assert.ok(preview.extra.confirmToken);
    assert.equal(mock.state.shares.length, 0);
    const created = await shareCanvas(ctx({ ...baseParams, confirm: true, confirmToken: preview.extra.confirmToken }));
    assert.equal(created.created, true); assert.equal(created.shareId, 77); assert.equal(created.status, 'processing');
    assert.equal(mock.state.shares.length, 1);
    const post = mock.state.requests.find((r) => r.method === 'POST' && r.path === '/api/v1/canvas/project-shares');
    assert.deepEqual(post.body.recipient_user_ids, [42]);
    assert.equal(post.body.project_id, 101);

    const listed = await shareCanvas(ctx({ op: 'list' }));
    assert.equal(listed.shares.length, 1); assert.equal(listed.shares[0].shareId, 77);
    const status = await shareCanvas(ctx({ op: 'status', shareId: 77 }));
    assert.equal(status.status, 'active'); assert.equal(status.copiedFileCount, 3);

    const revokePreview = await shareCanvas(ctx({ op: 'revoke', shareId: 77 })).catch((e) => e);
    assert.equal(revokePreview.code, 10);
    const revoked = await shareCanvas(ctx({ op: 'revoke', shareId: 77, confirm: true, confirmToken: revokePreview.extra.confirmToken }));
    assert.equal(revoked.revoked, true); assert.equal(revoked.status, 'disabled');
    assert.equal(mock.state.shares[0].status, 'disabled');
    // A second intentional share to the same recipients must use a new idempotency key.
    const preview2 = await shareCanvas(ctx(baseParams)).catch((e) => e);
    assert.equal(preview2.code, 10);
    assert.notEqual(preview2.extra.idempotencyKey, preview.extra.idempotencyKey);
    await shareCanvas(ctx({ ...baseParams, confirm: true, confirmToken: preview2.extra.confirmToken }));
    const posts = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/canvas/project-shares');
    assert.equal(posts.length, 2);
    assert.notEqual(posts[0].body.idempotency_key, posts[1].body.idempotency_key);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R68 集成：run 自动参考+数量预览绑定正确且未确认不写入；apply_result 多结果写为同批候选节点', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r68-gen-'));
  try {
    const doc = { version: 1, elements: [
      { id: 'image_a', type: 'image', position: { x: 0, y: 0 }, size: { width: 256, height: 256 }, zIndex: 1, src: 'https://cdn.test/ref-a.png' },
      { id: 'image_b', type: 'image', position: { x: 300, y: 0 }, size: { width: 256, height: 256 }, zIndex: 2, src: 'https://cdn.test/ref-b.png' },
      { id: 'image_target', type: 'image', position: { x: 100, y: 100 }, size: { width: 512, height: 512 }, zIndex: 3, isProcessing: true,
        generator: { kind: 'image', model: 'mock-tool', inputs: { prompt: 'x', n: 3 } } },
    ], canvasName: '生成画布' };
    mock.state.projects.set(102, { id: 102, name: '生成画布', canvas_data: clone(doc), content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 102, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);

    const previewErr = await run(ctx({ canvasId: 102, toolId: 'mock-tool', prompt: '测试', refs: ['image_a', { elementId: 'image_b', role: 'first_frame' }], count: 2 })).catch((e) => e);
    assert.equal(previewErr.code, 10);
    assert.equal(previewErr.extra.inputBindings.find((b) => b.field === 'first_frame').elementId, 'image_b');
    assert.equal(previewErr.extra.inputBindings.find((b) => b.field === 'images').elementId, 'image_a');
    assert.equal(previewErr.extra.batch.requestedCount, 2);
    assert.equal(previewErr.extra.estimatedCost, 4);
    assert.equal(previewErr.extra.wsConnected, false);
    assert.equal(previewErr.extra.webClientsOnline, 0);
    assert.match(previewErr.extra.wsWarning, /REST/);
    assert.equal(mock.state.requests.some((r) => r.method === 'POST' && r.path === '/api/v1/tasks'), false);
    assert.equal(mock.state.requests.some((r) => r.method === 'PUT' && r.path === '/api/v1/canvas/projects'), false);

    const submitId = 'sub-batch-1';
    writeJob(root, 102, {
      schemaVersion: 1, submitId, operatorKey: 'owner-1', canvasId: 102, elementId: 'image_target', type: 'image', taskType: 'image',
      toolId: 'mock-tool', state: 'running', taskId: 'task-batch-1', batch: { requestedCount: 3, countField: 'n' }, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const applied = await applyResult(ctx({ submitId, canvasId: 102 }));
    assert.equal(applied.applied, true);
    assert.equal(applied.candidates.length, 3);
    const savedDoc = mock.state.projects.get(102).canvas_data;
    const imageEls = savedDoc.elements.filter((e) => e.type === 'image');
    assert.equal(imageEls.length, 5); // 2 refs + target + 2 extra candidates
    const candidates = imageEls.filter((e) => e.batchId);
    assert.equal(candidates.length, 3);
    assert.deepEqual(candidates.map((e) => e.batchIndex).sort(), [0, 1, 2]);
    assert.deepEqual(candidates.map((e) => e.src).sort(), ['https://cdn.test/a.png', 'https://cdn.test/b.png', 'https://cdn.test/c.png']);
    assert.ok(candidates.every((e) => e.batchCount === 3 && e.sourceTaskId === 'task-batch-1'));
    const primary = savedDoc.elements.find((e) => e.id === 'image_target');
    assert.equal(primary.batchIndex, 0); assert.equal(primary.src, 'https://cdn.test/a.png');
    assert.equal(primary.isProcessing, false);
    const job = readJob(root, 102, submitId);
    assert.equal(job.state, 'applied'); assert.equal(job.result.batch.batchCount, 3);
    // 批量新增候选节点也属于结果节点：旧 job 没有 sourceElementIds 时回退到 job.elementId（原目标节点）连线。
    const extraIds = candidates.filter((e) => e.batchIndex > 0).map((e) => e.id);
    assert.equal(extraIds.length, 2);
    const firstExtra = candidates.find((e) => e.batchIndex === 1);
    assert.equal(firstExtra.position.x - (100 + 512), 300);
    for (const extraId of extraIds) {
      assert.equal(savedDoc.elements.filter((e) => e.type === 'connector' && e.startElementId === 'image_target' && e.endElementId === extraId).length, 1);
    }
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R68 集成：run 确认提交时把自动参考与 count 写入任务 userInput/job，并创建处理节点', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r68-submit-'));
  try {
    const doc = { version: 1, elements: [
      { id: 'image_a', type: 'image', position: { x: 0, y: 0 }, size: { width: 256, height: 256 }, zIndex: 1, src: 'https://cdn.test/ref-a.png' },
      { id: 'image_b', type: 'image', position: { x: 300, y: 0 }, size: { width: 256, height: 256 }, zIndex: 2, src: 'https://cdn.test/ref-b.png' },
    ], canvasName: '提交画布' };
    mock.state.projects.set(103, { id: 103, name: '提交画布', canvas_data: clone(doc), content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 103, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);
    const submitted = await run(ctx({
      canvasId: 103, toolId: 'mock-tool', prompt: '日出', refs: ['image_a', { elementId: 'image_b', role: 'first_frame' }], count: 3, confirm: true,
    }));
    assert.equal(submitted.taskId, 'task-run-1');
    assert.equal(submitted.batch.requestedCount, 3);
    assert.equal(submitted.inputBindings.find((b) => b.field === 'first_frame').elementId, 'image_b');
    const post = mock.state.requests.find((r) => r.method === 'POST' && r.path === '/api/v1/tasks');
    assert.ok(post);
    assert.equal(post.body.userInput.n, 3);
    assert.equal(post.body.userInput.first_frame, 'https://cdn.test/ref-b.png');
    assert.deepEqual(post.body.userInput.images, ['https://cdn.test/ref-a.png']);
    assert.equal(post.body.task_type, 3);
    const job = readJob(root, 103, submitted.submitId);
    assert.equal(job.state, 'submitted');
    assert.equal(job.batch.requestedCount, 3);
    const saved = mock.state.projects.get(103).canvas_data;
    const element = saved.elements.find((e) => e.id === submitted.elementId);
    assert.ok(element);
    assert.equal(element.type, 'image');
    assert.equal(element.isProcessing, true);
    assert.equal(element.taskId, 'task-run-1');
    assert.equal(element.generator.inputs.n, 3);
    assert.equal(element.generator.inputs.first_frame, 'https://cdn.test/ref-b.png');
    // 通用连线：新节点自动从本次使用的 refs 原始元素（image_a + image_b）连线，而不是按工具/输出类型硬编码。
    const genericConnectors = saved.elements.filter((e) => e.type === 'connector' && e.endElementId === submitted.elementId);
    assert.equal(genericConnectors.length, 2);
    assert.deepEqual(genericConnectors.map((e) => e.startElementId).sort(), ['image_a', 'image_b']);
    assert.equal(submitted.connectors.length, 2);
    assert.deepEqual(job.sourceElementIds.sort(), ['image_a', 'image_b']);
    assert.equal(job.createdElement, true);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R68 集成：720 类 inputs.images 签名 URL 自动匹配画布最新副本→连线+近源摆放，显式 refs/connectSources 优先', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r68-media-link-'));
  try {
    const mediaPath = '/private/100081/image_poster_720.png';
    const signedUrl = `https://image.myreels.tv${mediaPath}?token=eyJ.signed.token`;
    const posterOld = {
      id: 'poster_old', type: 'image', position: { x: 0, y: 0 }, size: { width: 640, height: 360 }, zIndex: 6,
      fileId: 69039, fileName: '商品海报 16_9 · 内容锚定测试.png', src: `https://image.myreels.tv${mediaPath}`,
    };
    const posterNew = {
      id: 'poster_new', type: 'image', position: { x: 1000, y: 0 }, size: { width: 640, height: 360 }, zIndex: 12,
      fileId: 69039, fileName: '商品海报 16_9 · 内容锚定测试.png', src: `https://image.myreels.ai${mediaPath}`,
    };
    const doc = { version: 1, elements: [posterOld, posterNew], canvasName: '全景连线画布' };
    mock.state.projects.set(108, { id: 108, name: '全景连线画布', canvas_data: clone(doc), content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 108, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);

    // 1) 不传 refs，仅像 720 全景那样把签名参考图 URL 放进 inputs.images
    const first = await run(ctx({
      canvasId: 108, toolId: 'mock-tool', inputs: { prompt: '清晨户外产品 360 全景', images: [signedUrl] }, confirm: true,
    }));
    assert.ok(first.taskId);
    assert.equal(first.placement.mode, 'near-element');
    assert.equal(first.placement.anchor.elementId, 'poster_new');
    assert.equal(first.placement.spacing, 320); // max(300, 640*0.5)
    let saved = mock.state.projects.get(108).canvas_data;
    const firstNode = saved.elements.find((e) => e.id === first.elementId);
    assert.equal(firstNode.position.x - (posterNew.position.x + posterNew.size.width), 320);
    assert.equal(firstNode.generator.sourceElementId, 'poster_new');
    let conns = saved.elements.filter((e) => e.type === 'connector' && e.endElementId === first.elementId);
    assert.equal(conns.length, 1);
    assert.equal(conns[0].startElementId, 'poster_new'); // 同文件多副本只连最新的那张
    let job = readJob(root, 108, first.submitId);
    assert.equal(job.sourceElementId, 'poster_new');
    assert.deepEqual(job.sourceElementIds, ['poster_new']);

    // 2) 显式 refs 指定旧副本：以调用方选择为准，不额外推断新副本造成双连线
    const second = await run(ctx({
      canvasId: 108, toolId: 'mock-tool', refs: ['poster_old'], inputs: { prompt: '第二张全景' }, confirm: true,
    }));
    saved = mock.state.projects.get(108).canvas_data;
    conns = saved.elements.filter((e) => e.type === 'connector' && e.endElementId === second.elementId);
    assert.equal(conns.length, 1);
    assert.equal(conns[0].startElementId, 'poster_old');
    job = readJob(root, 108, second.submitId);
    assert.deepEqual(job.sourceElementIds, ['poster_old']);

    // 3) 显式 connectSources:[] 关闭自动推断连线
    const third = await run(ctx({
      canvasId: 108, toolId: 'mock-tool', inputs: { prompt: '第三张全景', images: [signedUrl] }, connectSources: [], confirm: true,
    }));
    saved = mock.state.projects.get(108).canvas_data;
    conns = saved.elements.filter((e) => e.type === 'connector' && e.endElementId === third.elementId);
    assert.equal(conns.length, 0);
    job = readJob(root, 108, third.submitId);
    assert.deepEqual(job.sourceElementIds, []);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R68 集成：create_subject 自动从源图片到主体节点建立引用连线，并返回 connectorId', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r68-subject-conn-'));
  try {
    const doc = { version: 1, elements: [
      { id: 'image_a', type: 'image', position: { x: 10, y: 20 }, size: { width: 512, height: 512 }, zIndex: 1, src: 'https://cdn.test/ref-a.png' },
    ], canvasName: '主体画布' };
    mock.state.projects.set(104, { id: 104, name: '主体画布', canvas_data: clone(doc), content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 104, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);
    const direct = buildSubjectSourceConnector({ sourceElementId: 'image_a', subjectElementId: 'element_x', zIndex: 9 });
    assert.equal(direct.startElementId, 'image_a'); assert.equal(direct.endElementId, 'element_x');
    assert.equal(direct.connectorType, 'curved-arrow'); assert.equal(direct.lineWidth, 0.5);

    const created = await createSubject(ctx({ canvasId: 104, provider: 'kling', elementId: 'image_a', name: '测试主体', description: '测试', confirm: true }));
    assert.equal(created.created, true);
    assert.ok(created.connectorId);
    assert.equal(created.connectedFromElementId, 'image_a');
    const saved = mock.state.projects.get(104).canvas_data;
    const connector = saved.elements.find((e) => e.id === created.connectorId);
    assert.ok(connector);
    assert.equal(connector.type, 'connector');
    assert.equal(connector.startElementId, 'image_a');
    assert.equal(connector.endElementId, created.elementId);
    assert.equal(connector.connectorType, 'curved-arrow');
    const subjectEl = saved.elements.find((e) => e.id === created.elementId);
    assert.equal(subjectEl.position.x - (10 + 512), 300); // connector-friendly gap for subject nodes too
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R73：入项目资产时对画布内部文件夹（Library Assets 等）给出警告，根目录/自定义文件夹不警告', () => {
  assert.match(archiveFolderTargetWarning({ folder_key: 'library', name: 'Library Assets' }), /项目资产.*根目录|根目录.*项目资产/);
  assert.match(archiveFolderTargetWarning({ folderKey: 'temp' }), /内部文件夹/);
  assert.match(archiveFolderTargetWarning({ folder_key: 'script' }), /内部文件夹/);
  assert.equal(archiveFolderTargetWarning({ folder_key: 'root', name: '第一次创作' }), '');
  assert.equal(archiveFolderTargetWarning({ folder_key: 'custom_folder' }), '');
});

test('R74 集成：视频故事分析/生成走友好别名提交并创建故事板节点/连线；apply_result 写回故事数据，video_story 读取/导出 CSV', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-v74-story-'));
  try {
    const doc = { version: 1, elements: [
      { id: 'video_clip', type: 'video', position: { x: 100, y: 100 }, size: { width: 640, height: 360 }, zIndex: 1, src: 'https://cdn.test/clip.mp4', fileId: 5001 },
    ], canvasName: '故事板画布' };
    mock.state.projects.set(105, { id: 105, name: '故事板画布', canvas_data: clone(doc), content_revision: 1, contentRevision: 1 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 105, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);

    // 分析预览：不写画布、不提交
    const aPreview = await run(ctx({ canvasId: 105, toolId: 'video-story-analysis', refs: ['video_clip'], inputs: { output_language: 'zh' } })).catch((e) => e);
    assert.equal(aPreview.code, 10);
    assert.equal(aPreview.extra.outputType, 'video-story');
    assert.equal(aPreview.extra.storyMode, 'analyze');
    assert.equal(aPreview.extra.estimatedCost, 11);
    assert.equal(aPreview.extra.inputBindings.find((b) => b.field === 'video_url').elementId, 'video_clip');
    assert.equal(mock.state.requests.some((r) => r.method === 'POST' && r.path === '/api/v1/tasks'), false);
    // 只传 refs、不传 inputs 也应能自动绑定视频并进入估价阶段
    const refsOnly = await run(ctx({ canvasId: 105, toolId: 'video-story-analysis', refs: ['video_clip'] })).catch((e) => e);
    assert.equal(refsOnly.code, 10);
    assert.equal(refsOnly.extra.inputBindings.find((b) => b.field === 'video_url').elementId, 'video_clip');

    // 分析确认：创建 pending 故事板 + 源视频→故事板连线 + job(type=video-story)
    const aSubmitted = await run(ctx({
      canvasId: 105, toolId: 'video-story-analysis', refs: ['video_clip'], inputs: { output_language: 'zh' },
      submitId: aPreview.extra.submitId, confirm: true,
    }));
    assert.equal(aSubmitted.type, 'video-story');
    assert.equal(aSubmitted.taskId, 'task-run-1');
    let saved = mock.state.projects.get(105).canvas_data;
    const storyEl = saved.elements.find((e) => e.id === aSubmitted.elementId);
    assert.equal(storyEl.type, 'video-story');
    assert.equal(storyEl.videoStory.name, 'Video Analysis');
    assert.equal(storyEl.sourceElementId, 'video_clip');
    assert.equal(storyEl.isProcessing, true);
    assert.ok(saved.elements.some((e) => e.type === 'connector' && e.startElementId === 'video_clip' && e.endElementId === aSubmitted.elementId && e.lineColor === '#06b6d4'));
    const aJob = readJob(root, 105, aSubmitted.submitId);
    assert.equal(aJob.type, 'video-story');
    assert.equal(aJob.taskType, 'video');
    assert.equal(aJob.storyMode, 'analyze');
    const storyPost = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tasks').pop();
    assert.equal(storyPost.body.userInput.source_video_node_id, 'video_clip');
    assert.match(String(storyPost.body.userInput.job_id), /^canvas-video-story-video_clip-/);

    // 也支持用 elementId 指定源视频：新建故事板，不覆盖源视频元素
    const ePreview = await run(ctx({ canvasId: 105, toolId: 'video-story-analysis', elementId: 'video_clip', inputs: { output_language: 'en' } })).catch((e) => e);
    assert.equal(ePreview.code, 10);
    assert.equal(ePreview.extra.inputBindings.find((b) => b.field === 'video_url').elementId, 'video_clip');
    const eSubmitted = await run(ctx({
      canvasId: 105, toolId: 'video-story-analysis', elementId: 'video_clip', inputs: { output_language: 'en' },
      submitId: ePreview.extra.submitId, confirm: true,
    }));
    assert.notEqual(eSubmitted.elementId, 'video_clip');
    saved = mock.state.projects.get(105).canvas_data;
    assert.equal(saved.elements.find((e) => e.id === 'video_clip').type, 'video');
    assert.equal(saved.elements.find((e) => e.id === eSubmitted.elementId).sourceElementId, 'video_clip');
    assert.ok(saved.elements.some((e) => e.type === 'connector' && e.startElementId === 'video_clip' && e.endElementId === eSubmitted.elementId));

    // 源视频 elementId 与显式 video_url 同时提供时不因重复绑定报错（仍可从源元素建立连线）
    const dupPreview = await run(ctx({ canvasId: 105, toolId: 'video-story-analysis', elementId: 'video_clip', inputs: { video_url: 'https://cdn.test/explicit.mp4', output_language: 'en' } })).catch((e) => e);
    assert.equal(dupPreview.code, 10);
    assert.equal(dupPreview.extra.storyMode, 'analyze');
    const dupSubmitted = await run(ctx({
      canvasId: 105, toolId: 'video-story-analysis', elementId: 'video_clip', inputs: { video_url: 'https://cdn.test/explicit.mp4', output_language: 'en' },
      submitId: dupPreview.extra.submitId, confirm: true,
    }));
    assert.notEqual(dupSubmitted.elementId, 'video_clip');
    const dupPost = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tasks').pop();
    assert.equal(dupPost.body.userInput.video_url, 'https://cdn.test/explicit.mp4');
    assert.equal(dupPost.body.userInput.source_video_node_id, 'video_clip');

    // 生成预览 + 确认：新建无连线的故事板（title/summary 必填校验由平台 schema 约束）
    const gPreview = await run(ctx({
      canvasId: 105, toolId: 'video-story-script',
      inputs: { story_title: '新故事', story_summary: '女孩在舞台上讲述自己的故事', style: '写实', output_language: 'zh', target_duration_seconds: 20 },
    })).catch((e) => e);
    assert.equal(gPreview.code, 10);
    assert.equal(gPreview.extra.outputType, 'video-story');
    assert.equal(gPreview.extra.storyMode, 'generate');
    assert.equal(gPreview.extra.estimatedCost, 11);
    // WebUI 故事剧本表单默认值（output_language/target_duration_seconds/input_type）
    assert.equal(gPreview.extra.inputsKeys.includes('input_type'), true);
    // 故事剧本无媒体字段（非 processing 工具）也必须做 schema 必填校验
    const gInvalid = await run(ctx({ canvasId: 105, toolId: 'video-story-script', inputs: { story_title: '缺梗概' } })).catch((e) => e);
    assert.equal(gInvalid.code, 2);
    assert.match(String(gInvalid.message || ''), /story_summary/);
    const gSubmitted = await run(ctx({
      canvasId: 105, toolId: 'video-story-script',
      inputs: { story_title: '新故事', story_summary: '女孩在舞台上讲述自己的故事', style: '写实', output_language: 'zh', target_duration_seconds: 20 },
      submitId: gPreview.extra.submitId, confirm: true,
    }));
    saved = mock.state.projects.get(105).canvas_data;
    const genStory = saved.elements.find((e) => e.id === gSubmitted.elementId);
    assert.equal(genStory.type, 'video-story');
    assert.equal(genStory.fileName, '新故事');
    assert.equal(genStory.videoStory.rows.length, 0);
    assert.equal(genStory.videoStory.storySummary, '女孩在舞台上讲述自己的故事');
    assert.equal(saved.elements.some((e) => e.type === 'connector' && e.endElementId === gSubmitted.elementId), false);
    // WebUI runVideoStoryScriptTask 一样自动管理 job_id / source_video_node_id
    const gPost = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tasks').pop();
    assert.match(String(gPost.body.userInput.job_id), /^canvas-video-story-script-/);
    assert.ok(String(gPost.body.userInput.job_id).includes(gSubmitted.elementId));
    assert.equal(gPost.body.userInput.source_video_node_id, gSubmitted.elementId);
    assert.equal(gPost.body.userInput.input_type, 'auto');
    assert.equal(gPost.body.userInput.output_language, 'zh');

    // 用已有 pending 故事板 + 已完成任务验证 apply_result 写回、自动补连线、读取与 CSV 导出
    const doc2 = { version: 1, elements: [
      { id: 'video_clip', type: 'video', position: { x: 0, y: 0 }, size: { width: 640, height: 360 }, zIndex: 1, src: 'https://cdn.test/clip.mp4' },
      { id: 'element_story', type: 'video-story', position: { x: 720, y: 0 }, size: { width: 1280, height: 960 }, zIndex: 2, fileName: 'Video Analysis',
        isProcessing: true, processingType: 'ai-video-story-generation', taskId: 'task-story-1', sourceElementId: 'video_clip',
        videoStory: { type: 'video-story', name: 'Video Analysis', rows: [], shotColumns: [], sourceVideoNodeId: 'video_clip' } },
    ], canvasName: '故事板画布' };
    mock.state.projects.set(106, { id: 106, name: '故事板画布', canvas_data: clone(doc2), content_revision: 1, contentRevision: 1 });
    mock.state.bindings.push({ id: 2, canvas_project_id: 106, canvas_project_group_id: 5 });
    writeJob(root, 106, {
      schemaVersion: 1, submitId: 'sub-story-1', operatorKey: 'owner-1', canvasId: 106, elementId: 'element_story',
      type: 'video-story', taskType: 'video', toolId: 'pr-7133bb81', title: '视频解析', state: 'running', taskId: 'task-story-1',
      sourceElementId: 'video_clip', storyMode: 'analyze', storyMeta: { defaultName: 'Video Analysis', outputLanguage: 'zh', sourceElementId: 'video_clip' },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const applied = await applyResult(ctx({ submitId: 'sub-story-1', canvasId: 106 }));
    assert.equal(applied.applied, true);
    assert.equal(applied.type, 'video-story');
    assert.equal(applied.result.rowCount, 2);
    assert.equal(applied.story.rows[0].visual_description, '废墟地铁站');
    assert.equal(applied.story.rows[1].frameUrl, 'https://cdn.test/f2.jpg');
    const saved2 = mock.state.projects.get(106).canvas_data;
    const filled = saved2.elements.find((e) => e.id === 'element_story');
    assert.equal(filled.isProcessing, false);
    assert.equal(filled.videoStory.rows.length, 2);
    assert.equal(filled.videoStory.storyTitle, '地铁奇遇');
    assert.equal(filled.fileName, '地铁奇遇');
    assert.ok(saved2.elements.some((e) => e.type === 'connector' && e.startElementId === 'video_clip' && e.endElementId === 'element_story'));
    const job2 = readJob(root, 106, 'sub-story-1');
    assert.equal(job2.state, 'applied');
    assert.equal(job2.result.rowCount, 2);

    const got = await videoStory(ctx({ canvasId: 106, op: 'get', elementId: 'element_story' }));
    assert.equal(got.rowCount, 2);
    assert.equal(got.videoStory.rows[1].video_motion_prompt, undefined);
    assert.equal(got.videoStory.rows[0].video_motion_prompt, '缓慢推进');
    const list = await videoStory(ctx({ canvasId: 106, op: 'get' }));
    assert.equal(list.total, 1);
    const exp = await videoStory(ctx({ canvasId: 106, op: 'export_csv', elementId: 'element_story' }));
    assert.equal(exp.rowCount, 2);
    assert.ok(existsSync(exp.filePath));
    const csv = readFileSync(exp.filePath, 'utf8');
    assert.ok(csv.startsWith('\uFEFF'));
    assert.match(csv, /shot_number/);
    assert.match(csv, /废墟地铁站/);
    assert.match(csv, /frameUrl/);

    // WebUI-equivalent per-row generation inputs & merged video prompt
    const imgInputs = await videoStory(ctx({ canvasId: 106, op: 'generation_inputs', elementId: 'element_story', kind: 'image' }));
    assert.equal(imgInputs.kind, 'image');
    assert.equal(imgInputs.items.length, 2);
    assert.ok(imgInputs.items[0].prompt.startsWith('地铁站画面'));
    assert.match(imgInputs.items[0].prompt, /Image generation details:/);
    assert.match(imgInputs.items[0].prompt, /Shot: 1/);
    assert.equal(imgInputs.items[0].inputs.prompt, imgInputs.items[0].prompt);
    assert.equal(imgInputs.items[0].inputs.duration, undefined);
    assert.equal(imgInputs.items[0].frameUrl, 'https://cdn.test/f1.jpg');
    assert.equal(imgInputs.items[1].frameUrl, 'https://cdn.test/f2.jpg');
    assert.ok(imgInputs.items[1].prompt.startsWith('微光植物特写'));
    const vidInputs = await videoStory(ctx({ canvasId: 106, op: 'generation_inputs', elementId: 'element_story', kind: 'video' }));
    assert.equal(vidInputs.kind, 'video');
    assert.equal(vidInputs.items.length, 1);
    assert.equal(vidInputs.items[0].rowIndex, 0);
    assert.equal(vidInputs.items[0].rowNumber, 1);
    assert.equal(vidInputs.items[0].inputs.duration, 4);
    assert.match(vidInputs.items[0].prompt, /Video generation details:/);
    assert.deepEqual(vidInputs.skippedRowNumbers, [2]);
    assert.match(vidInputs.mergedVideoPrompt, /Global Direction:/);
    assert.match(vidInputs.mergedVideoPrompt, /Motion Prompt: 缓慢推进/);
    assert.match(vidInputs.mergedVideoPrompt, /Shot 2 \| 4s-8s/);
    const row1Inputs = await videoStory(ctx({ canvasId: 106, op: 'generation_inputs', elementId: 'element_story', kind: 'video', rowIndex: 0 }));
    assert.equal(row1Inputs.items.length, 1);
    const missingVideoPrompt = await videoStory(ctx({ canvasId: 106, op: 'generation_inputs', elementId: 'element_story', kind: 'video', rowNumber: 2 })).catch((e) => e);
    assert.equal(missingVideoPrompt.code, 3);
    const badRow = await videoStory(ctx({ canvasId: 106, op: 'generation_inputs', elementId: 'element_story', kind: 'image', rowNumber: 9 })).catch((e) => e);
    assert.equal(badRow.code, 2);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R75/R76：视频高清增强/去字幕按源视频时长估价并带入执行；始终新建结果节点+连线，不覆盖源视频；精细化字幕默认参数正确', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-v75-est-'));
  try {
    const doc = { version: 1, elements: [
      { id: 'video_clip', type: 'video', position: { x: 0, y: 0 }, size: { width: 360, height: 640 }, zIndex: 1, src: 'https://cdn.test/clip.mp4', duration: 4, fileId: 5002, fileName: 'source.mp4', originalWidth: 720, originalHeight: 1280 },
    ], canvasName: '估价画布' };
    mock.state.projects.set(107, { id: 107, name: '估价画布', canvas_data: clone(doc), content_revision: 1, contentRevision: 1 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 107, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);

    const enhRefs = await run(ctx({ canvasId: 107, toolId: 'video-enhance', refs: ['video_clip'] })).catch((e) => e);
    assert.equal(enhRefs.code, 10);
    assert.equal(enhRefs.extra.estimatedCost, 40);
    assert.equal(enhRefs.extra.inputBindings.find((b) => b.field === 'video_url').elementId, 'video_clip');
    assert.equal(enhRefs.extra.inputsKeys.includes('video_url_duration'), true);
    const enhReq = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tools/pr-90ecd058/estimate-cost').pop();
    assert.equal(enhReq.body.userInput.video_url_duration, 4);
    assert.equal(enhReq.body.userInput.tool_version, 'standard');
    assert.equal(enhReq.body.userInput.scene, 'common');
    assert.equal(enhReq.body.userInput.resolution, '1080p');
    assert.equal(enhReq.body.userInput.resolution_mode, 'preset');
    assert.equal(enhReq.body.userInput.bitrate_level, 'medium');
    assert.equal(enhReq.body.userInput.resolution_limit, undefined);
    for (const key of ['tool_version', 'scene', 'resolution', 'resolution_mode', 'bitrate_level']) {
      assert.equal(enhRefs.extra.inputsKeys.includes(key), true, `standard enhance inputs missing ${key}`);
    }

    const enhEl = await run(ctx({ canvasId: 107, toolId: 'video-enhance', elementId: 'video_clip' })).catch((e) => e);
    assert.equal(enhEl.code, 10);
    assert.equal(enhEl.extra.estimatedCost, 40);
    assert.equal(enhEl.extra.inputBindings.find((b) => b.field === 'video_url').elementId, 'video_clip');
    assert.equal(enhEl.extra.inputsKeys.includes('video_url_duration'), true);
    assert.equal(enhEl.extra.plannedElementId, undefined);
    assert.equal(enhEl.extra.sourceElementId, 'video_clip');
    assert.equal(mock.state.requests.some((r) => r.method === 'POST' && r.path === '/api/v1/tasks'), false);

    const enhSubmitted = await run(ctx({
      canvasId: 107, toolId: 'video-enhance', elementId: 'video_clip',
      submitId: enhEl.extra.submitId, confirm: true,
    }));
    assert.notEqual(enhSubmitted.elementId, 'video_clip');
    let saved = mock.state.projects.get(107).canvas_data;
    assert.equal(saved.elements.find((e) => e.id === 'video_clip').src, 'https://cdn.test/clip.mp4');
    const enhOut = saved.elements.find((e) => e.id === enhSubmitted.elementId);
    assert.equal(enhOut.type, 'video');
    assert.equal(enhOut.sourceElementId, 'video_clip');
    assert.equal(enhOut.isProcessing, true);
    assert.equal(enhOut.generator.sourceElementId, 'video_clip');
    // 对齐 WebUI 处理副本：继承源视频显示尺寸/文件名/原始尺寸，避免竖屏结果被默认横屏尺寸拉伸
    assert.deepEqual(enhOut.size, { width: 360, height: 640 });
    assert.equal(enhOut.fileName, 'source.mp4');
    assert.equal(enhOut.originalWidth, 720);
    assert.equal(enhOut.originalHeight, 1280);
    assert.equal(enhOut.duration, 4);
    assert.ok(saved.elements.some((e) => e.type === 'connector' && e.startElementId === 'video_clip' && e.endElementId === enhSubmitted.elementId && e.connectorType === 'curved-arrow'));
    let taskPost = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tasks').pop();
    assert.equal(taskPost.body.userInput.video_url_duration, 4);
    assert.equal(taskPost.body.userInput.video_url, 'https://cdn.test/clip.mp4');
    assert.equal(taskPost.body.userInput.tool_version, 'standard');
    assert.equal(taskPost.body.userInput.scene, 'common');
    assert.equal(taskPost.body.userInput.resolution, '1080p');
    assert.equal(taskPost.body.userInput.resolution_limit, undefined);

    // 专业版：scene 隐藏并移除；可见字段继续归一化
    const prof = await run(ctx({ canvasId: 107, toolId: 'video-enhance', refs: ['video_clip'], inputs: { tool_version: 'professional', scene: 'ugc', resolution: '2k' } })).catch((e) => e);
    assert.equal(prof.code, 10);
    assert.equal(prof.extra.estimatedCost, 40);
    assert.equal(prof.extra.inputsKeys.includes('scene'), false);
    const profReq = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tools/pr-90ecd058/estimate-cost').pop();
    assert.equal(profReq.body.userInput.tool_version, 'professional');
    assert.equal(profReq.body.userInput.scene, undefined);
    assert.equal(profReq.body.userInput.resolution, '2k');
    assert.equal(profReq.body.userInput.resolution_mode, 'preset');

    const subEl = await run(ctx({ canvasId: 107, toolId: 'video-subtitle-remove', elementId: 'video_clip' })).catch((e) => e);
    assert.equal(subEl.code, 10);
    assert.equal(subEl.extra.estimatedCost, 12);
    assert.equal(subEl.extra.inputsKeys.includes('duration'), true);
    assert.equal(subEl.extra.inputsKeys.includes('video_url_duration'), false);
    assert.equal(subEl.extra.plannedElementId, undefined);
    assert.equal(subEl.extra.sourceElementId, 'video_clip');
    const subReq = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tools/volcengine-video-subtitle-removal/estimate-cost').pop();
    assert.equal(subReq.body.userInput.duration, 4);
    assert.equal(subReq.body.userInput.video_url, 'https://cdn.test/clip.mp4');

    const subSubmitted = await run(ctx({
      canvasId: 107, toolId: 'video-subtitle-remove', elementId: 'video_clip',
      submitId: subEl.extra.submitId, confirm: true,
    }));
    assert.notEqual(subSubmitted.elementId, 'video_clip');
    saved = mock.state.projects.get(107).canvas_data;
    assert.equal(saved.elements.find((e) => e.id === 'video_clip').src, 'https://cdn.test/clip.mp4');
    const subOut = saved.elements.find((e) => e.id === subSubmitted.elementId);
    assert.equal(subOut.type, 'video');
    assert.equal(subOut.sourceElementId, 'video_clip');
    assert.deepEqual(subOut.size, { width: 360, height: 640 });
    assert.equal(subOut.fileName, 'source.mp4');
    assert.equal(subOut.duration, 4);
    assert.ok(saved.elements.some((e) => e.type === 'connector' && e.startElementId === 'video_clip' && e.endElementId === subSubmitted.elementId));
    taskPost = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tasks').pop();
    assert.equal(taskPost.body.userInput.duration, 4);
    assert.equal(taskPost.body.userInput.model, 'volcengine-aimediakit-erase-video-subtitle');
    assert.equal(taskPost.body.userInput.video_url, 'https://cdn.test/clip.mp4');

    // 精细化字幕：默认参数与 WebUI 一致，并通过估价接口校验模型/参数可被接受
    const subPro = await run(ctx({ canvasId: 107, toolId: 'video-subtitle-remove-pro', refs: ['video_clip'] })).catch((e) => e);
    assert.equal(subPro.code, 10);
    assert.equal(subPro.extra.estimatedCost, 12);
    for (const key of ['model', 'mode', 'model_version', 'output_encode_mode', 'duration', 'video_url']) {
      assert.equal(subPro.extra.inputsKeys.includes(key), true, `pro inputs missing ${key}`);
    }
    const proReq = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tools/volcengine-video-subtitle-removal/estimate-cost').pop();
    assert.equal(proReq.body.userInput.model, 'volcengine-aimediakit-erase-video-subtitle-pro');
    assert.equal(proReq.body.userInput.mode, 'Text');
    assert.equal(proReq.body.userInput.model_version, 'v5');
    assert.equal(proReq.body.userInput.output_encode_mode, 'Quality');
    assert.equal(proReq.body.userInput.duration, 4);

    // 用户显式覆盖精细化字幕参数时保留（不被别名默认值覆盖）；时长仍以源视频真实值为准
    const proOverride = await run(ctx({ canvasId: 107, toolId: 'video-subtitle-remove-pro', refs: ['video_clip'], inputs: {
      mode: 'Box', model_version: 'v5.6', output_encode_mode: 'Standard',
      erase_ratio_location: [{ top_left_x: 0.1, top_left_y: 0.2, bottom_right_x: 0.8, bottom_right_y: 0.9 }], duration: 999,
    } })).catch((e) => e);
    assert.equal(proOverride.code, 10);
    assert.equal(proOverride.extra.estimatedCost, 12);
    const overrideReq = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tools/volcengine-video-subtitle-removal/estimate-cost').pop();
    assert.equal(overrideReq.body.userInput.model, 'volcengine-aimediakit-erase-video-subtitle-pro');
    assert.equal(overrideReq.body.userInput.mode, 'Box');
    assert.equal(overrideReq.body.userInput.model_version, 'v5.6');
    assert.equal(overrideReq.body.userInput.output_encode_mode, 'Standard');
    assert.equal(overrideReq.body.userInput.erase_ratio_location.length, 1);
    assert.equal(overrideReq.body.userInput.duration, 4);

    // 只给显式视频地址且无源元素：拿不到时长时不伪造，返回提示并使用平台默认估价
    const noDuration = await run(ctx({ canvasId: 107, toolId: 'video-enhance', inputs: { video_url: 'https://cdn.test/no-duration.mp4' } })).catch((e) => e);
    assert.equal(noDuration.code, 10);
    assert.equal(noDuration.extra.estimatedCost, 195);
    assert.ok(noDuration.extra.estimateDurationNotice);
    assert.equal(noDuration.extra.inputsKeys.includes('video_url_duration'), false);
    assert.equal(noDuration.extra.inputsKeys.includes('tool_version'), true);
    const noDurationReq = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tools/pr-90ecd058/estimate-cost').pop();
    assert.equal(noDurationReq.body.userInput.video_url, 'https://cdn.test/no-duration.mp4');
    assert.equal(noDurationReq.body.userInput.video_url_duration, undefined);
    assert.equal(noDurationReq.body.userInput.tool_version, 'standard');
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R79 边缘/生命周期：故事脚本校验、显式 URL 分析、pending/failed/empty/详情结果、幂等/force、video_story 错误路径、视频结果回写保留复合元数据', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-v79-edge-'));
  try {
    const doc = { version: 1, elements: [
      { id: 'video_src', type: 'video', position: { x: 0, y: 0 }, size: { width: 300, height: 500 }, zIndex: 1, src: 'https://cdn.test/src.mp4', duration: 5, fileId: 6001, fileName: 'src.mp4' },
      { id: 'image_src', type: 'image', position: { x: 0, y: 700 }, size: { width: 300, height: 300 }, zIndex: 1, src: 'https://cdn.test/img.png' },
    ], canvasName: '边界画布' };
    mock.state.projects.set(109, { id: 109, name: '边界画布', canvas_data: clone(doc), content_revision: 1, contentRevision: 1 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 109, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);

    // 故事剧本 schema 校验（非媒体 processing 分支之外）
    const noTitle = await run(ctx({ canvasId: 109, toolId: 'video-story-script', inputs: { story_summary: '梗概' } })).catch((e) => e);
    assert.equal(noTitle.code, 2);
    assert.match(String(noTitle.message), /story_title/);
    const blankSummary = await run(ctx({ canvasId: 109, toolId: 'video-story-script', inputs: { story_title: '标题', story_summary: '   ' } })).catch((e) => e);
    assert.equal(blankSummary.code, 2);
    assert.match(String(blankSummary.message), /story_summary/);
    const badLang = await run(ctx({ canvasId: 109, toolId: 'video-story-script', inputs: { story_title: '标题', story_summary: '梗概', output_language: 'fr' } })).catch((e) => e);
    assert.equal(badLang.code, 2);
    assert.match(String(badLang.message), /output_language/);
    const badDuration = await run(ctx({ canvasId: 109, toolId: 'video-story-script', inputs: { story_title: '标题', story_summary: '梗概', target_duration_seconds: 'abc' } })).catch((e) => e);
    assert.equal(badDuration.code, 2);
    assert.match(String(badDuration.message), /target_duration_seconds/);
    const scriptPreview = await run(ctx({ canvasId: 109, toolId: 'video-story-script', inputs: {
      story_title: ' 边界测试 ', story_summary: '一个简短的梗概', input_type: 'outline', output_language: 'ja', target_duration_seconds: 35,
    } })).catch((e) => e);
    assert.equal(scriptPreview.code, 10);
    assert.equal(scriptPreview.extra.estimatedCost, 11);
    assert.equal(scriptPreview.extra.storyMode, 'generate');
    assert.equal(scriptPreview.extra.inputsKeys.includes('input_type'), true);
    assert.equal(mock.state.requests.some((r) => r.method === 'POST' && r.path === '/api/v1/tasks'), false);

    // 故事分析：引用不存在 / 源元素非视频 / 仅显式 URL
    const missingRef = await run(ctx({ canvasId: 109, toolId: 'video-story-analysis', refs: ['missing_video'] })).catch((e) => e);
    assert.equal(missingRef.code, 3);
    const imageSource = await run(ctx({ canvasId: 109, toolId: 'video-story-analysis', elementId: 'image_src', inputs: { video_url: 'https://cdn.test/explicit.mp4' } })).catch((e) => e);
    // 预期在任何确认/写入之前就因源元素类型错误被拒绝（若返回 10 则说明校验顺序有缺陷）
    assert.equal(imageSource.code, 2);
    assert.match(String(imageSource.message), /视频/);
    const urlPreview = await run(ctx({ canvasId: 109, toolId: 'video-story-analysis', inputs: { video_url: 'https://cdn.test/explicit-only.mp4' } })).catch((e) => e);
    assert.equal(urlPreview.code, 10);
    assert.equal(urlPreview.extra.inputBindings, undefined);
    assert.equal(urlPreview.extra.outputType, 'video-story');
    assert.equal(urlPreview.extra.storyMode, 'analyze');
    const urlSubmitted = await run(ctx({ canvasId: 109, toolId: 'video-story-analysis', inputs: { video_url: 'https://cdn.test/explicit-only.mp4' }, submitId: urlPreview.extra.submitId, confirm: true }));
    assert.equal(urlSubmitted.type, 'video-story');
    let saved109 = mock.state.projects.get(109).canvas_data;
    const urlStory = saved109.elements.find((e) => e.id === urlSubmitted.elementId);
    assert.equal(urlStory.type, 'video-story');
    assert.equal(urlStory.sourceElementId, undefined);
    assert.equal(saved109.elements.some((e) => e.type === 'connector' && e.endElementId === urlSubmitted.elementId), false);
    const urlPost = mock.state.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/tasks').pop();
    assert.equal(urlPost.body.userInput.video_url, 'https://cdn.test/explicit-only.mp4');
    assert.equal(urlPost.body.userInput.source_video_node_id, undefined);
    assert.match(String(urlPost.body.userInput.job_id), /^canvas-video-story-source-/);

    // 生命周期测试画布
    const pendingStory = { type: 'video-story', name: 'Video Analysis', rows: [], shotColumns: [], storyTitle: 'Video Analysis', raw: {} };
    const elements = [
      { id: 'video_src', type: 'video', position: { x: 0, y: 0 }, size: { width: 300, height: 500 }, zIndex: 1, src: 'https://cdn.test/src.mp4', duration: 5, fileId: 6001, fileName: 'src.mp4' },
      { id: 'element_story', type: 'video-story', position: { x: 400, y: 0 }, size: { width: 1280, height: 960 }, zIndex: 2, fileName: 'Video Analysis', isProcessing: true, taskId: 'task-story-1', sourceElementId: 'video_src', videoStory: pendingStory },
      { id: 'element_pending', type: 'video-story', position: { x: 400, y: 100 }, size: { width: 1280, height: 960 }, zIndex: 2, fileName: 'Pending', isProcessing: true, taskId: 'task-story-pending', sourceElementId: 'video_src', videoStory: pendingStory },
      { id: 'element_failed', type: 'video-story', position: { x: 400, y: 200 }, size: { width: 1280, height: 960 }, zIndex: 2, fileName: 'Failed', isProcessing: true, taskId: 'task-story-failed', sourceElementId: 'video_src', videoStory: pendingStory },
      { id: 'element_detail', type: 'video-story', position: { x: 400, y: 300 }, size: { width: 1280, height: 960 }, zIndex: 2, fileName: 'Video Analysis', isProcessing: true, taskId: 'task-story-detail', sourceElementId: 'video_src', videoStory: pendingStory },
      { id: 'element_empty', type: 'video-story', position: { x: 400, y: 400 }, size: { width: 1280, height: 960 }, zIndex: 2, fileName: 'Empty', isProcessing: true, taskId: 'task-story-empty', sourceElementId: 'video_src', videoStory: pendingStory },
    ];
    mock.state.projects.set(110, { id: 110, name: '生命周期画布', canvas_data: { version: 1, elements: clone(elements) }, content_revision: 1, contentRevision: 1 });
    mock.state.bindings.push({ id: 2, canvas_project_id: 110, canvas_project_group_id: 5 });
    const mkStoryJob = (submitId, elementId, taskId) => ({
      schemaVersion: 1, submitId, operatorKey: 'owner-1', canvasId: 110, elementId, type: 'video-story', taskType: 'video',
      toolId: 'pr-7133bb81', title: '视频解析', state: 'running', taskId, sourceElementId: 'video_src',
      storyMode: 'analyze', storyMeta: { defaultName: 'Video Analysis', outputLanguage: 'zh', sourceElementId: 'video_src' },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    writeJob(root, 110, mkStoryJob('sub-pending', 'element_pending', 'task-story-pending'));
    writeJob(root, 110, mkStoryJob('sub-failed', 'element_failed', 'task-story-failed'));
    writeJob(root, 110, mkStoryJob('sub-empty', 'element_empty', 'task-story-empty'));
    writeJob(root, 110, mkStoryJob('sub-detail', 'element_detail', 'task-story-detail'));

    const pendingErr = await applyResult(ctx({ submitId: 'sub-pending', canvasId: 110 })).catch((e) => e);
    assert.equal(pendingErr.reason, 'task_pending');
    let saved110 = mock.state.projects.get(110).canvas_data;
    assert.equal(saved110.elements.find((e) => e.id === 'element_pending').isProcessing, true);

    const failedErr = await applyResult(ctx({ submitId: 'sub-failed', canvasId: 110 })).catch((e) => e);
    assert.equal(failedErr.code, 13);
    assert.equal(failedErr.reason, 'task_failed');
    saved110 = mock.state.projects.get(110).canvas_data;
    assert.equal(saved110.elements.find((e) => e.id === 'element_failed').isProcessing, false);
    assert.equal(saved110.elements.find((e) => e.id === 'element_failed').processingTaskPhase, 'failed');
    assert.equal(saved110.elements.find((e) => e.id === 'element_failed').videoStory.rows.length, 0);
    assert.equal(readJob(root, 110, 'sub-failed').state, 'failed');

    const emptyErr = await applyResult(ctx({ submitId: 'sub-empty', canvasId: 110 })).catch((e) => e);
    assert.equal(emptyErr.reason, 'story_result_missing');
    saved110 = mock.state.projects.get(110).canvas_data;
    assert.equal(saved110.elements.find((e) => e.id === 'element_empty').isProcessing, true);
    assert.equal(saved110.elements.find((e) => e.id === 'element_empty').videoStory.rows.length, 0);
    assert.notEqual(readJob(root, 110, 'sub-empty').state, 'applied');

    // 仅任务详情带结构化结果（external 没有 resultData）也应解析
    const detailApplied = await applyResult(ctx({ submitId: 'sub-detail', canvasId: 110 }));
    assert.equal(detailApplied.applied, true);
    assert.equal(detailApplied.type, 'video-story');
    assert.equal(detailApplied.story.storyTitle, '详情故事');
    assert.equal(detailApplied.story.rows.length, 1);
    assert.equal(detailApplied.story.rows[0].frameUrl, 'https://cdn.test/d1.jpg');
    saved110 = mock.state.projects.get(110).canvas_data;
    assert.equal(saved110.elements.find((e) => e.id === 'element_detail').fileName, '详情故事');
    assert.equal(saved110.elements.find((e) => e.id === 'element_detail').isProcessing, false);
    assert.equal(saved110.elements.filter((e) => e.type === 'connector' && e.startElementId === 'video_src' && e.endElementId === 'element_detail').length, 1);

    const repeat = await applyResult(ctx({ submitId: 'sub-detail', canvasId: 110 }));
    assert.equal(repeat.alreadyApplied, true);
    assert.equal(repeat.delivery, 'none');
    const forced = await applyResult(ctx({ submitId: 'sub-detail', canvasId: 110, force: true }));
    assert.equal(forced.applied, true);
    saved110 = mock.state.projects.get(110).canvas_data;
    assert.equal(saved110.elements.filter((e) => e.type === 'connector' && e.startElementId === 'video_src' && e.endElementId === 'element_detail').length, 1);

    // video_story 边界：非故事板、无效 op/kind/行号、失败/空故事板读取
    const nonStory = await videoStory(ctx({ canvasId: 110, op: 'get', elementId: 'video_src' })).catch((e) => e);
    assert.equal(nonStory.code, 2);
    const badOp = await videoStory(ctx({ canvasId: 110, op: 'unknown', elementId: 'element_detail' })).catch((e) => e);
    assert.equal(badOp.code, 2);
    const badKind = await videoStory(ctx({ canvasId: 110, op: 'generation_inputs', elementId: 'element_detail', kind: 'audio' })).catch((e) => e);
    assert.equal(badKind.code, 2);
    const badRowZero = await videoStory(ctx({ canvasId: 110, op: 'generation_inputs', elementId: 'element_detail', kind: 'image', rowNumber: 0 })).catch((e) => e);
    assert.equal(badRowZero.code, 2);
    const badRowHigh = await videoStory(ctx({ canvasId: 110, op: 'generation_inputs', elementId: 'element_detail', kind: 'image', rowIndex: 5 })).catch((e) => e);
    assert.equal(badRowHigh.code, 2);
    const imgSource = await videoStory(ctx({ canvasId: 110, op: 'generation_inputs', elementId: 'element_detail', kind: 'image' }));
    assert.equal(imgSource.items[0].prompt.startsWith('详情图片提示词'), true);
    assert.equal(imgSource.items[0].inputs.prompt, imgSource.items[0].prompt);
    assert.equal(imgSource.items[0].frameUrl, 'https://cdn.test/d1.jpg');
    const vidSource = await videoStory(ctx({ canvasId: 110, op: 'generation_inputs', elementId: 'element_detail', kind: 'video' }));
    assert.equal(vidSource.items[0].inputs.duration, 3);
    assert.equal(vidSource.items[0].prompt.startsWith('详情视频提示词'), true);
    assert.match(vidSource.mergedVideoPrompt, /Title: 详情故事/);
    const exportEmpty = await videoStory(ctx({ canvasId: 110, op: 'export_csv', elementId: 'element_failed' })).catch((e) => e);
    assert.equal(exportEmpty.code, 3);
    const genEmpty = await videoStory(ctx({ canvasId: 110, op: 'generation_inputs', elementId: 'element_failed', kind: 'video' })).catch((e) => e);
    assert.equal(genEmpty.code, 3);
    const gotDetail = await videoStory(ctx({ canvasId: 110, op: 'get', elementId: 'element_detail' }));
    assert.equal(gotDetail.videoStory.rows[0].frameUrl, 'https://cdn.test/d1.jpg');

    // 视频结果回写：复合新节点写完 src/fileId/fileName，清除 processing，保留源关联/尺寸/时长，源视频与连线不变
    const videoDoc = { version: 1, elements: [
      { id: 'video_src', type: 'video', position: { x: 0, y: 0 }, size: { width: 360, height: 640 }, zIndex: 1, src: 'https://cdn.test/src.mp4', duration: 4, fileId: 6002, fileName: 'source.mp4' },
      { id: 'enh_out', type: 'video', position: { x: 500, y: 0 }, size: { width: 360, height: 640 }, zIndex: 2, fileName: 'source.mp4', isProcessing: true, processingType: 'ai-video-generation', taskId: 'task-video-1',
        sourceElementId: 'video_src', duration: 4, originalWidth: 720, originalHeight: 1280, generator: { kind: 'video', inputs: { video_url: 'https://cdn.test/src.mp4' } } },
      { id: 'elt_conn', type: 'connector', connectorType: 'curved-arrow', startElementId: 'video_src', endElementId: 'enh_out', lineColor: 'rgba(176, 186, 198, 0.85)', lineWidth: 0.5, position: { x: 0, y: 0 }, size: { width: 0, height: 0 }, zIndex: 0 },
    ], canvasName: '视频结果画布' };
    mock.state.projects.set(111, { id: 111, name: '视频结果画布', canvas_data: clone(videoDoc), content_revision: 1, contentRevision: 1 });
    mock.state.bindings.push({ id: 3, canvas_project_id: 111, canvas_project_group_id: 5 });
    writeJob(root, 111, {
      schemaVersion: 1, submitId: 'sub-video-1', operatorKey: 'owner-1', canvasId: 111, elementId: 'enh_out', type: 'video', taskType: 'video',
      toolId: 'pr-90ecd058', title: '视频高清增强', state: 'running', taskId: 'task-video-1', sourceElementId: 'video_src',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const videoApplied = await applyResult(ctx({ submitId: 'sub-video-1', canvasId: 111 }));
    assert.equal(videoApplied.applied, true);
    assert.equal(videoApplied.type, 'video');
    const saved111 = mock.state.projects.get(111).canvas_data;
    const outEl = saved111.elements.find((e) => e.id === 'enh_out');
    assert.equal(outEl.src, 'https://cdn.test/enhanced.mp4');
    assert.equal(outEl.fileId, 7001);
    assert.equal(outEl.fileName, 'enhanced.mp4');
    assert.equal(outEl.isProcessing, false);
    assert.equal(outEl.taskId, undefined);
    assert.equal(outEl.sourceElementId, 'video_src');
    assert.deepEqual(outEl.size, { width: 360, height: 640 });
    assert.equal(outEl.duration, 4);
    assert.equal(saved111.elements.find((e) => e.id === 'video_src').src, 'https://cdn.test/src.mp4');
    assert.equal(saved111.elements.filter((e) => e.type === 'connector' && e.startElementId === 'video_src' && e.endElementId === 'enh_out').length, 1);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R81 集成：视频生成字幕模板创建 source→subtitle 连线；apply_result 对旧任务补齐连线', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r81-sub-'));
  try {
    const doc = { version: 1, elements: [
      { id: 'video_src', type: 'video', position: { x: 0, y: 0 }, size: { width: 540, height: 960 }, zIndex: 3, src: 'https://cdn.test/test.mp4', fileId: 69417, fileName: 'test.mp4', originalWidth: 480, originalHeight: 854, duration: 28.041667 },
    ], canvasName: '字幕测试' };
    mock.state.projects.set(112, { id: 112, name: '字幕测试', canvas_data: clone(doc), content_revision: 1, contentRevision: 1 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 112, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);
    const base = { canvasId: 112, toolId: 'pr-7f28d374', elementId: 'video_src', inputs: { model: 'video-to-subtitle' } };
    const preview = await run(ctx(base)).catch((e) => e);
    assert.equal(preview.code, 10);
    assert.equal(preview.extra.estimatedCost, 11);
    assert.equal(preview.extra.outputType, 'subtitle');
    assert.equal(mock.state.requests.some((r) => r.method === 'POST' && r.path === '/api/v1/tasks'), false);
    const submitId = preview.extra.submitId;
    const submitted = await run(ctx({ ...base, submitId, confirm: true }));
    assert.equal(submitted.type, 'subtitle');
    assert.equal(submitted.created, true);
    let saved = mock.state.projects.get(112).canvas_data;
    const subEl = saved.elements.find((e) => e.id === submitted.elementId);
    assert.ok(subEl && subEl.type === 'subtitle');
    assert.equal(submitted.placement.spacing, 300);
    assert.equal(subEl.position.x - (0 + 540), 300);
    assert.equal(saved.elements.filter((e) => e.type === 'connector' && e.startElementId === 'video_src' && e.endElementId === submitted.elementId).length, 1);
    const applied = await applyResult(ctx({ submitId, canvasId: 112 }));
    assert.equal(applied.applied, true);
    saved = mock.state.projects.get(112).canvas_data;
    const appliedSub = saved.elements.find((e) => e.id === submitted.elementId);
    assert.equal(appliedSub.fileId, 7002);
    assert.match(String(appliedSub.subtitleContent || ''), /hello/);
    assert.equal(saved.elements.filter((e) => e.type === 'connector' && e.startElementId === 'video_src' && e.endElementId === submitted.elementId).length, 1);
    // Older job applied before the connector fix: remove the line and force reapply -> backfilled once.
    saved.elements = saved.elements.filter((e) => !(e.type === 'connector' && e.endElementId === submitted.elementId));
    const reapplied = await applyResult(ctx({ submitId, canvasId: 112, force: true }));
    assert.equal(reapplied.applied, true);
    saved = mock.state.projects.get(112).canvas_data;
    assert.equal(saved.elements.filter((e) => e.type === 'connector' && e.startElementId === 'video_src' && e.endElementId === submitted.elementId).length, 1);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R83 通用连线：任意工具新建结果节点默认从使用的源元素/refs 连线；Agent 可用 connectSources 覆盖', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r83-generic-links-'));
  try {
    const doc = { version: 1, elements: [
      { id: 'video_src', type: 'video', position: { x: 0, y: 0 }, size: { width: 640, height: 360 }, zIndex: 3, src: 'https://cdn.test/src.mp4', fileId: 5001, duration: 4 },
      { id: 'image_src', type: 'image', position: { x: 0, y: 900 }, size: { width: 512, height: 512 }, zIndex: 4, src: 'https://cdn.test/ref.png', fileId: 5002 },
    ], canvasName: '通用连线测试' };
    mock.state.projects.set(113, { id: 113, name: '通用连线测试', canvas_data: clone(doc), content_revision: 1, contentRevision: 1 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 113, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);
    const base = { canvasId: 113, toolId: 'pr-7f28d374', elementId: 'video_src', inputs: { model: 'video-extract-audio' } };
    // 1) 模板视频提取音频：输出 audio（并非字幕/故事板/视频复合），仍应自动从 video_src 连线
    const p1 = await run(ctx(base)).catch((e) => e);
    assert.equal(p1.code, 10);
    assert.equal(p1.extra.outputType, 'audio');
    assert.equal(p1.extra.estimatedCost, 11);
    assert.equal(mock.state.requests.some((r) => r.method === 'POST' && r.path === '/api/v1/tasks'), false);
    const s1 = await run(ctx({ ...base, submitId: p1.extra.submitId, confirm: true }));
    assert.equal(s1.type, 'audio');
    assert.equal(s1.created, true);
    assert.equal(s1.connectors.length, 1);
    assert.equal(s1.connectors[0].sourceElementId, 'video_src');
    // 生成结果与源元素之间使用可视连线间距（WebUI 同规则：横向 max(300, 源宽*0.5)）
    assert.equal(s1.placement.spacing, 320);
    let saved = mock.state.projects.get(113).canvas_data;
    assert.equal(saved.elements.filter((e) => e.type === 'connector' && e.startElementId === 'video_src' && e.endElementId === s1.elementId).length, 1);
    const linkedAudioEl = saved.elements.find((e) => e.id === s1.elementId);
    assert.equal(linkedAudioEl.position.x - (0 + 640), 320);
    assert.deepEqual(connectorResultSpacing({ width: 540, height: 960 }, 'right'), 300);
    assert.deepEqual(connectorResultSpacing({ width: 1920, height: 1080 }, 'right'), 960);
    assert.deepEqual(connectorResultSpacing({ width: 540, height: 960 }, 'below'), 288);
    const job1 = readJob(root, 113, s1.submitId);
    assert.equal(job1.createdElement, true);
    assert.equal(job1.connectSourcesExplicit, false);
    assert.deepEqual(job1.sourceElementIds, ['video_src']);
    // 2) Agent 决策不连线：connectSources=false（或 []），预览回显且提交后不生成任何指向新节点的连线
    const p2 = await run(ctx({ ...base, connectSources: false })).catch((e) => e);
    assert.equal(p2.code, 10);
    assert.deepEqual(p2.extra.connectSources, []);
    const s2 = await run(ctx({ ...base, connectSources: false, submitId: p2.extra.submitId, confirm: true }));
    assert.equal(s2.connectors, undefined);
    saved = mock.state.projects.get(113).canvas_data;
    assert.equal(saved.elements.some((e) => e.type === 'connector' && e.endElementId === s2.elementId), false);
    const job2 = readJob(root, 113, s2.submitId);
    assert.equal(job2.connectSourcesExplicit, true);
    assert.deepEqual(job2.sourceElementIds, []);
    // 3) Agent 决定只连指定原始节点：源仍是 video_src，但只连 image_src
    const p3 = await run(ctx({ ...base, connectSources: ['image_src'] })).catch((e) => e);
    assert.equal(p3.code, 10);
    assert.deepEqual(p3.extra.connectSources, ['image_src']);
    const s3 = await run(ctx({ ...base, connectSources: ['image_src'], submitId: p3.extra.submitId, confirm: true }));
    saved = mock.state.projects.get(113).canvas_data;
    assert.deepEqual(saved.elements.filter((e) => e.type === 'connector' && e.endElementId === s3.elementId).map((e) => e.startElementId), ['image_src']);
    const job3 = readJob(root, 113, s3.submitId);
    assert.equal(job3.connectSourcesExplicit, true);
    assert.deepEqual(job3.sourceElementIds, ['image_src']);
    // 4) 决策参数校验在估价/确认前：不存在的源报 3，非法类型报 2
    const missing = await run(ctx({ ...base, connectSources: ['missing_src'] })).catch((e) => e);
    assert.equal(missing.code, 3);
    const badType = await run(ctx({ ...base, connectSources: { bad: true } })).catch((e) => e);
    assert.equal(badType.code, 2);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R84 故事板 apply_result 也遵循 connectSources 决策：显式禁用不补线，显式自定义源只连指定源', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r84-story-links-'));
  try {
    const makeStory = (id, z) => ({
      id, type: 'video-story', position: { x: 720, y: z * 1000 }, size: { width: 1280, height: 960 }, zIndex: z,
      fileName: 'Video Analysis', isProcessing: true, processingType: 'ai-video-story-generation', taskId: 'task-story-1', sourceElementId: 'video_clip',
      videoStory: { type: 'video-story', name: 'Video Analysis', rows: [], shotColumns: [], sourceVideoNodeId: 'video_clip' },
    });
    const doc = { version: 1, elements: [
      { id: 'video_clip', type: 'video', position: { x: 0, y: 0 }, size: { width: 640, height: 360 }, zIndex: 1, src: 'https://cdn.test/clip.mp4' },
      { id: 'image_ref', type: 'image', position: { x: 0, y: 600 }, size: { width: 512, height: 512 }, zIndex: 2, src: 'https://cdn.test/ref.png' },
      makeStory('story_no_link', 3),
      makeStory('story_custom_link', 4),
    ], canvasName: '故事板连线决策' };
    mock.state.projects.set(114, { id: 114, name: '故事板连线决策', canvas_data: clone(doc), content_revision: 1, contentRevision: 1 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 114, canvas_project_group_id: 5 });
    const ctx = makeCtx(mock, root);
    const jobBase = {
      schemaVersion: 1, operatorKey: 'owner-1', canvasId: 114, type: 'video-story', taskType: 'video', toolId: 'pr-7133bb81', title: '视频解析',
      state: 'running', taskId: 'task-story-1', sourceElementId: 'video_clip', storyMode: 'analyze', createdElement: true,
      storyMeta: { defaultName: 'Video Analysis', outputLanguage: 'zh', sourceElementId: 'video_clip' },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    writeJob(root, 114, { ...jobBase, submitId: 'sub-story-no-link', elementId: 'story_no_link', connectSourcesExplicit: true, sourceElementIds: [] });
    writeJob(root, 114, { ...jobBase, submitId: 'sub-story-custom-link', elementId: 'story_custom_link', connectSourcesExplicit: true, sourceElementIds: ['image_ref'] });
    const appliedNo = await applyResult(ctx({ submitId: 'sub-story-no-link', canvasId: 114 }));
    assert.equal(appliedNo.applied, true);
    let saved = mock.state.projects.get(114).canvas_data;
    assert.equal(saved.elements.filter((e) => e.type === 'connector' && e.endElementId === 'story_no_link').length, 0);
    const appliedCustom = await applyResult(ctx({ submitId: 'sub-story-custom-link', canvasId: 114 }));
    assert.equal(appliedCustom.applied, true);
    saved = mock.state.projects.get(114).canvas_data;
    assert.deepEqual(saved.elements.filter((e) => e.type === 'connector' && e.endElementId === 'story_custom_link').map((e) => e.startElementId), ['image_ref']);
    // 幂等：force 重放不会重复连线，也不会把被禁用的源视频连线补回来
    await applyResult(ctx({ submitId: 'sub-story-no-link', canvasId: 114, force: true }));
    await applyResult(ctx({ submitId: 'sub-story-custom-link', canvasId: 114, force: true }));
    saved = mock.state.projects.get(114).canvas_data;
    assert.equal(saved.elements.filter((e) => e.type === 'connector' && e.endElementId === 'story_no_link').length, 0);
    assert.deepEqual(saved.elements.filter((e) => e.type === 'connector' && e.endElementId === 'story_custom_link').map((e) => e.startElementId), ['image_ref']);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R90 集成：同一 submitId 并发 apply_result 串行化，只回写一次且不重复连线/版本', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r68-concurrent-apply-'));
  try {
    const doc = {
      version: 1,
      elements: [
        { id: 'video_src', type: 'video', position: { x: 0, y: 0 }, size: { width: 360, height: 640 }, zIndex: 1, fileId: 5002, src: 'https://cdn.test/src.mp4' },
        {
          id: 'video_out', type: 'video', position: { x: 800, y: 0 }, size: { width: 360, height: 640 }, zIndex: 2,
          fileName: 'source.mp4', isProcessing: true, processingType: 'ai-video-generation', processingTaskPhase: 'running',
          taskId: 'task-video-1', generator: { kind: 'video', model: 'mock-tool', inputs: {} },
        },
      ],
      canvasName: '并发回写画布',
    };
    mock.state.projects.set(115, { id: 115, name: '并发回写画布', canvas_data: clone(doc), content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 115, canvas_project_group_id: 5 });
    const submitId = 'sub-concurrent-apply';
    writeJob(root, 115, {
      schemaVersion: 1, submitId, operatorKey: 'owner-1', canvasId: 115, elementId: 'video_out', type: 'video', taskType: 'video',
      createdElement: true, sourceElementId: 'video_src', sourceElementIds: ['video_src'], toolId: 'mock-tool',
      title: '并发回写', state: 'succeeded', taskId: 'task-video-1', estimatedCost: 1, actualCost: null, error: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const ctx = makeCtx(mock, root);
    const [first, second] = await Promise.all([
      applyResult(ctx({ submitId, canvasId: 115 })),
      applyResult(ctx({ submitId, canvasId: 115 })),
    ]);
    assert.equal([first, second].filter((r) => r.applied === true && !r.alreadyApplied).length, 1);
    assert.equal([first, second].filter((r) => r.alreadyApplied === true).length, 1);
    const saved = mock.state.projects.get(115).canvas_data;
    const outs = saved.elements.filter((e) => e.type === 'video' && e.id !== 'video_src');
    assert.equal(outs.length, 1);
    assert.equal(outs[0].id, 'video_out');
    assert.equal(outs[0].isProcessing, false);
    assert.equal(outs[0].src, 'https://cdn.test/enhanced.mp4');
    const conns = saved.elements.filter((e) => e.type === 'connector' && e.startElementId === 'video_src' && e.endElementId === 'video_out');
    assert.equal(conns.length, 1);
    assert.equal(readJob(root, 115, submitId).state, 'applied');
    // 只应命中一次任务状态查询（第二次在锁内命中 applied 直接幂等返回）
    const externalPolls = mock.state.requests.filter((r) => r.method === 'GET' && r.path === '/api/v1/tasks/external/task-video-1');
    assert.equal(externalPolls.length, 1);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R90 集成：run_status 与 apply_result 并发时串行，已 applied 的 job 不会被状态轮询降级', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r68-concurrent-status-'));
  try {
    const doc = {
      version: 1,
      elements: [
        { id: 'video_src', type: 'video', position: { x: 0, y: 0 }, size: { width: 360, height: 640 }, zIndex: 1, fileId: 5002, src: 'https://cdn.test/src.mp4' },
        {
          id: 'video_out', type: 'video', position: { x: 800, y: 0 }, size: { width: 360, height: 640 }, zIndex: 2,
          fileName: 'source.mp4', isProcessing: true, processingType: 'ai-video-generation', processingTaskPhase: 'running',
          taskId: 'task-video-1', generator: { kind: 'video', model: 'mock-tool', inputs: {} },
        },
      ],
      canvasName: '状态并发画布',
    };
    mock.state.projects.set(116, { id: 116, name: '状态并发画布', canvas_data: clone(doc), content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 116, canvas_project_group_id: 5 });
    const submitId = 'sub-concurrent-status';
    writeJob(root, 116, {
      schemaVersion: 1, submitId, operatorKey: 'owner-1', canvasId: 116, elementId: 'video_out', type: 'video', taskType: 'video',
      createdElement: true, sourceElementId: 'video_src', sourceElementIds: ['video_src'], toolId: 'mock-tool',
      title: '状态并发', state: 'running', taskId: 'task-video-1', estimatedCost: 1, actualCost: null, error: null,
      autoApplyError: 'old transient error', autoApplyAttempts: 2, autoApplyUpdatedAt: new Date().toISOString(),
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const ctx = makeCtx(mock, root);
    await Promise.all([
      runStatus(ctx({ submitId, canvasId: 116 })),
      applyResult(ctx({ submitId, canvasId: 116 })),
    ]);
    let job = readJob(root, 116, submitId);
    assert.equal(job.state, 'applied');
    assert.equal(job.autoApplyError, undefined);
    assert.equal(job.autoApplyAttempts, undefined);
    const saved = mock.state.projects.get(116).canvas_data;
    assert.equal(saved.elements.find((e) => e.id === 'video_out').isProcessing, false);
    assert.equal(saved.elements.find((e) => e.id === 'video_out').src, 'https://cdn.test/enhanced.mp4');
    assert.equal(saved.elements.filter((e) => e.type === 'connector' && e.startElementId === 'video_src' && e.endElementId === 'video_out').length, 1);
    // 回写后再轮询也不能把 applied 降回 succeeded/running
    const after = await runStatus(ctx({ submitId, canvasId: 116 }));
    assert.equal(after.jobState, 'applied');
    assert.equal(after.next.includes('已回写过'), true);
    job = readJob(root, 116, submitId);
    assert.equal(job.state, 'applied');
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R90 集成：后台 watcher 走真实 runStatus/applyResult 自动回写——stale external → detail completed → 写回画布', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r68-watcher-e2e-'));
  try {
    const doc = {
      version: 1,
      elements: [
        { id: 'video_src', type: 'video', position: { x: 0, y: 0 }, size: { width: 360, height: 640 }, zIndex: 1, fileId: 5002, src: 'https://cdn.test/src.mp4' },
        {
          id: 'video_out', type: 'video', position: { x: 800, y: 0 }, size: { width: 360, height: 640 }, zIndex: 2,
          fileName: 'source.mp4', isProcessing: true, processingType: 'ai-video-generation', processingTaskPhase: 'running',
          taskId: 'task-stale-video', generator: { kind: 'video', model: 'mock-tool', inputs: {} },
        },
      ],
      canvasName: '后台回写端到端画布',
    };
    mock.state.projects.set(117, { id: 117, name: '后台回写端到端画布', canvas_data: clone(doc), content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 117, canvas_project_group_id: 5 });
    const submitId = 'sub-watcher-e2e';
    writeJob(root, 117, {
      schemaVersion: 1, submitId, operatorKey: 'owner-1', canvasId: 117, elementId: 'video_out', type: 'video', taskType: 'video',
      createdElement: true, sourceElementId: 'video_src', sourceElementIds: ['video_src'], toolId: 'mock-tool',
      title: '后台回写端到端', state: 'running', taskId: 'task-stale-video', estimatedCost: 1.2, actualCost: null, error: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const ctx = makeCtx(mock, root);
    const deps = ctx({}).deps;
    const watcher = createCanvasJobWatcher({ deps, runStatusFn: runStatus, applyResultFn: applyResult });
    const res = await watcher.tick();
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].submitId, submitId);
    assert.equal(res.results[0].action, 'applied');
    const saved = mock.state.projects.get(117).canvas_data;
    const out = saved.elements.find((e) => e.id === 'video_out');
    assert.equal(out.isProcessing, false);
    assert.equal(out.processingTaskPhase, 'completed');
    assert.equal(out.src, 'https://cdn.test/auto-applied.mp4');
    assert.equal(saved.elements.filter((e) => e.type === 'connector' && e.startElementId === 'video_src' && e.endElementId === 'video_out').length, 1);
    const job = readJob(root, 117, submitId);
    assert.equal(job.state, 'applied');
    assert.equal(job.taskStatus, 'completed');
    assert.equal(readJob(root, 117, submitId).autoApplyError, undefined);
    // 下一轮不再重复处理已 applied 任务
    const res2 = await watcher.tick();
    assert.deepEqual(res2.results, []);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R90 集成：后台 watcher 处理失败任务——stale external → detail failed，清理节点处理中状态并记录错误，不无限重试', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r68-watcher-fail-'));
  try {
    const doc = {
      version: 1,
      elements: [
        { id: 'video_src', type: 'video', position: { x: 0, y: 0 }, size: { width: 360, height: 640 }, zIndex: 1, fileId: 5002, src: 'https://cdn.test/src.mp4' },
        {
          id: 'video_out', type: 'video', position: { x: 800, y: 0 }, size: { width: 360, height: 640 }, zIndex: 2,
          fileName: 'source.mp4', isProcessing: true, processingType: 'ai-video-generation', processingTaskPhase: 'running',
          taskId: 'task-auto-fail', generator: { kind: 'video', model: 'mock-tool', inputs: {} },
        },
      ],
      canvasName: '后台失败清理画布',
    };
    mock.state.projects.set(118, { id: 118, name: '后台失败清理画布', canvas_data: clone(doc), content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 118, canvas_project_group_id: 5 });
    const submitId = 'sub-watcher-fail';
    writeJob(root, 118, {
      schemaVersion: 1, submitId, operatorKey: 'owner-1', canvasId: 118, elementId: 'video_out', type: 'video', taskType: 'video',
      createdElement: true, sourceElementId: 'video_src', sourceElementIds: ['video_src'], toolId: 'mock-tool',
      title: '后台失败清理', state: 'running', taskId: 'task-auto-fail', estimatedCost: 1, actualCost: null, error: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const ctx = makeCtx(mock, root);
    const watcher = createCanvasJobWatcher({ deps: ctx({}).deps, runStatusFn: runStatus, applyResultFn: applyResult });
    const res = await watcher.tick();
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].action, 'task_failed');
    const saved = mock.state.projects.get(118).canvas_data;
    const out = saved.elements.find((e) => e.id === 'video_out');
    assert.equal(out.isProcessing, false);
    assert.equal(out.processingTaskPhase, 'failed');
    assert.equal(out.taskFailure.message, 'upstream boom');
    const job = readJob(root, 118, submitId);
    assert.equal(job.state, 'failed');
    assert.equal(job.error, 'upstream boom');
    assert.equal(job.autoApplyAttempts, undefined);
    assert.equal(job.autoApplyError, undefined);
    const res2 = await watcher.tick();
    assert.deepEqual(res2.results, []);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});

test('R91 视频故事分析/生成对用户关闭：action/工具目录/run 入口均不可用；显式开启配置时保留代码仍可运行', async () => {
  const mock = await startMock();
  const root = mkdtempSync(join(tmpdir(), 'canvas-r91-story-disabled-'));
  try {
    assert.equal(getAction('video_story'), null);
    assert.equal(listActions().some((a) => a.name === 'video_story'), false);
    const doc = {
      version: 1,
      elements: [
        { id: 'video_clip', type: 'video', position: { x: 0, y: 0 }, size: { width: 360, height: 640 }, zIndex: 1, fileId: 5002, src: 'https://cdn.test/clip.mp4', duration: 4 },
      ],
      canvasName: '关闭验证画布',
    };
    mock.state.projects.set(119, { id: 119, name: '关闭验证画布', canvas_data: clone(doc), content_revision: 5, contentRevision: 5 });
    mock.state.bindings.push({ id: 1, canvas_project_id: 119, canvas_project_group_id: 5 });
    const disabledCtx = makeCtx(mock, root, {
      videoStoryFeaturesEnabled: false,
      promptResourceIds: ['pr-7133bb81', 'pr-d74dd271', 'pr-90ecd058'],
    });

    // 工具目录不再展示视频故事 prompt resources，但其它视频特色仍在
    const listed = await listToolsAction(disabledCtx({ canvasId: 119 }));
    assert.equal(listed.items.some((i) => /视频故事|视频解析|视频剧本|video-story/.test(`${i.name || ''} ${i.kind || ''}`)), false);
    assert.equal(listed.items.some((i) => String(i.name || '').includes('火山视频画质增强')), true);
    // 直接按工具 id 查详情也被拒绝
    const directLookup = await listToolsAction(disabledCtx({ canvasId: 119, toolId: 'pr-7133bb81' })).catch((e) => e);
    assert.equal(directLookup.code, 13);
    assert.match(directLookup.message, /视频故事.*取消接入/);

    // run：别名与真实工具 id 均被拒绝；不估价、不写画布、不提交任务
    for (const ident of ['video-story-analysis', 'video-story-script', 'video-story-generate']) {
      const err = await run(disabledCtx({ canvasId: 119, toolId: ident, inputs: { prompt: 'x' } })).catch((e) => e);
      assert.equal(err.code, 13, ident);
      assert.match(err.message, /视频故事.*取消接入/);
    }
    const directIdErr = await run(disabledCtx({ canvasId: 119, toolId: 'pr-7133bb81', inputs: { output_language: 'zh' } })).catch((e) => e);
    assert.equal(directIdErr.code, 13);
    assert.equal(mock.state.requests.some((r) => r.method === 'POST' && r.path === '/api/v1/tasks'), false);
    assert.equal(mock.state.requests.some((r) => r.method === 'PUT' && r.path === '/api/v1/canvas/projects'), false);

    // 代码保留：测试显式开启 videoStoryFeaturesEnabled=true 后，原功能仍能进入估价确认
    const enabledCtx = makeCtx(mock, root);
    const preview = await run(enabledCtx({ canvasId: 119, toolId: 'video-story-analysis', refs: ['video_clip'], inputs: { output_language: 'zh' } })).catch((e) => e);
    assert.equal(preview.code, 10);
    assert.equal(preview.extra.outputType, 'video-story');
    const enabledTools = await listToolsAction(makeCtx(mock, root, {
      promptResourceIds: ['pr-7133bb81', 'pr-d74dd271', 'pr-90ecd058'],
    })({ canvasId: 119 }));
    assert.equal(enabledTools.items.filter((i) => i.kind === 'video-story').length, 2);
  } finally {
    await mock.close(); rmSync(root, { recursive: true, force: true });
  }
});
