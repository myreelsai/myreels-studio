import test from 'node:test';
import assert from 'node:assert/strict';
import { renderCanvasResult, sanitizeForOutput } from '../lib/canvas/core/render.js';

const viewport = {
  zoom: 25, scale: 0.25, panOffset: { x: 0, y: 0 }, size: { width: 1440, height: 900 },
  source: 'assumed', assumed: true, center: { x: 2880, y: 1800 },
  visibleRect: { minX: 0, minY: 0, maxX: 5760, maxY: 3600 },
  note: 'zoom/panOffset 来自最近保存的 canvas_data',
};

test('renderCanvasResult(read): 模型可见文本包含 viewport 事实与元素坐标（供 Agent 判断摆放位置）', () => {
  const text = renderCanvasResult('read', {
    ok: true,
    data: {
      canvasId: 3301, name: '第一次创作', contentRevision: 20, elementCount: 2, byType: { image: 2 }, permission: 'edit', canEdit: true,
      viewport,
      elements: [
        { id: 'img1', type: 'image', position: { x: 240, y: 1032 }, size: { width: 512, height: 512 }, fileId: 69001, name: '狐狸', hasSrc: true },
        { id: 'txt1', type: 'text', position: { x: 100, y: 200 }, size: { width: 400, height: 120 }, textPreview: '片名待定' },
      ],
      truncated: false,
    },
  });
  assert.match(text, /myreels_canvas\(read\) ✓ canvasId=3301/);
  assert.match(text, /revision=20 elements=2/);
  assert.match(text, /viewport: zoom=25 scale=0\.25 pan=\(0,0\) size=1440x900 source=assumed\(assumed\) center=\(2880,1800\) visible=\(0,0\)-\(5760,3600\)/);
  assert.match(text, /viewport\.note=zoom\/panOffset 来自最近保存的 canvas_data/);
  assert.match(text, /- id=img1 type=image pos=\(240,1032\) size=512x512/);
  assert.match(text, /fileId=69001/);
  assert.match(text, /- id=txt1 type=text pos=\(100,200\) size=400x120 text="片名待定"/);
});

test('renderCanvasResult(read): full=true 原始元素的长 text/prompt/src 被摘要，不把整段素材/文本灌进模型', () => {
  const long = '很长的提示词'.repeat(100);
  const text = renderCanvasResult('read', {
    ok: true,
    data: {
      canvasId: 1, contentRevision: 2, elementCount: 1, viewport,
      elements: [{ id: 'e1', type: 'image', position: { x: 10, y: 20 }, size: { width: 100, height: 100 }, prompt: long, text: long, src: 'https://signed.example/x?sig=secret-long-url', childrenIds: ['a', 'b'] }],
    },
  });
  assert.match(text, /prompt="很长的提示词/);
  assert.match(text, /hasSrc=true/);
  assert.ok(!text.includes('sig=secret-long-url'));
  assert.ok(!text.includes(long));
  assert.match(text, /children=2/);
  assert.match(text, /- id=e1 type=image pos=\(10,20\) size=100x100/);
});

test('renderCanvasResult(add/upload/run): 模型能看到 placement 详情、节点位置、submitId/taskId/费用', () => {
  const placement = {
    mode: 'viewport-center', requestedCenter: { x: 2880, y: 1800 }, position: { x: 2680, y: 1740 },
    center: { x: 2880, y: 1800 }, moved: false, avoided: false, spacing: 20,
    viewport: { zoom: 25, scale: 0.25, panOffset: { x: 0, y: 0 }, size: { width: 1440, height: 900 }, source: 'assumed', assumed: true, center: { x: 2880, y: 1800 }, visibleRect: { minX: 0, minY: 0, maxX: 5760, maxY: 3600 } },
    insideViewport: true, fullyVisible: true,
  };
  const add = renderCanvasResult('add', {
    ok: true,
    data: { canvasId: 3301, revision: 21, delivery: 'realtime', live: true, dryRun: true, created: true, element: { id: 't1', type: 'text', position: { x: 2680, y: 1740 }, size: { width: 400, height: 120 }, zIndex: 4 }, placement },
  });
  assert.match(add, /placement: mode=viewport-center pos=\(2680,1740\) center=\(2880,1800\) requestedCenter=\(2880,1800\) moved=false avoided=false spacing=20 insideViewport=true fullyVisible=true/);
  assert.match(add, /placement\.viewport: zoom=25 scale=0\.25 pan=\(0,0\) size=1440x900 source=assumed\(assumed\) center=\(2880,1800\) visible=\(0,0\)-\(5760,3600\)/);
  assert.match(add, /element: id=t1 type=text pos=\(2680,1740\) size=400x120 z=4/);
  assert.match(add, /dryRun=true/);

  const run = renderCanvasResult('run', {
    ok: true,
    data: { submitId: 'sid-1', taskId: 'task-1', canvasId: 3301, elementId: 'gen-1', created: true, type: 'image', estimatedCost: 6, jobState: 'submitted', placement: { ...placement, insideViewport: false, strongly: undefined, suggestedPanOffset: { x: 100, y: -50 }, hint: '不会自动平移' } },
  });
  assert.match(run, /submitId=sid-1/);
  assert.match(run, /taskId=task-1/);
  assert.match(run, /estimatedCost=6/);
  assert.match(run, /jobState=submitted/);
  assert.match(run, /insideViewport=false/);
  assert.match(run, /placement\.suggestedPanOffset=\(100,-50\)/);

  const upload = renderCanvasResult('upload', {
    ok: true,
    data: { canvasId: 3301, revision: 22, uploaded: { fileId: 69010, fileName: 'a.png', fileSize: 1234, fileType: 'image/png' }, created: true, element: { id: 'u1', type: 'image', position: { x: 700, y: 650 }, size: { width: 512, height: 512 } }, placement: { ...placement, mode: 'viewport-center', position: { x: 700, y: 650 } } },
  });
  assert.match(upload, /uploaded: fileId=69010 fileName=a\.png/);
  assert.match(upload, /element: id=u1 type=image pos=\(700,650\) size=512x512/);
  assert.match(upload, /placement: mode=viewport-center/);

  const uploadDry = renderCanvasResult('upload', {
    ok: true,
    data: { canvasId: 3301, dryRun: true, path: 'D:/tmp/a.png', fileName: 'a.png', mimeType: 'image/png', elementType: 'image', wouldCreateElement: true },
  });
  assert.match(uploadDry, /dryRun=true/);
  assert.match(uploadDry, /path=D:\/tmp\/a\.png/);
  assert.match(uploadDry, /elementType=image/);
  assert.match(uploadDry, /wouldCreateElement=true/);
});

test('renderCanvasResult(error): 模型能看到 error.extra（confirmToken/submitId/estimatedCost）与 diagnostics', () => {
  const text = renderCanvasResult('run', {
    ok: false,
    error: { code: 10, message: '生成任务尚未确认：预估 6 点', reason: 'confirm_required', stage: 'validate', diagnostics: [{ detail: '先确认费用', suggestion: '向用户确认' }] },
    data: { estimatedCost: 6, submitId: 'sid-abc', canvasId: 3301, confirmToken: 'tok-xyz', remainingBudget: 500 },
  });
  assert.match(text, /^myreels_canvas\(run\) ✗ \[10\] 生成任务尚未确认：预估 6 点/);
  assert.match(text, /reason=confirm_required/);
  assert.match(text, /- 先确认费用 → 向用户确认/);
  assert.match(text, /"submitId":"sid-abc"/);
  assert.match(text, /"estimatedCost":6/);
  assert.match(text, /"confirmToken":"tok-xyz"/);

  const ensure = renderCanvasResult('ensure', {
    ok: false,
    error: { code: 10, message: '新建画布需要你手动确认绑定目标', reason: 'confirm_binding_required' },
    data: { projectId: 'p1', groupId: 976, canvasName: '新画布', confirmToken: 'tok-ensure' },
  });
  assert.match(ensure, /confirmToken":"tok-ensure"/);
  assert.match(ensure, /reason=confirm_binding_required/);
});

test('renderCanvasResult(help/generic): help 返回 data.text；其他 action 附带 JSON 数据（截断保护）', () => {
  const help = renderCanvasResult('help', { ok: true, data: { text: '我在画布上可以帮你做这些事\n1. 看画布' } });
  assert.equal(help, '我在画布上可以帮你做这些事\n1. 看画布');

  const list = renderCanvasResult('list', { ok: true, data: { count: 2, delivered: 'rest', items: [{ canvasId: 3301, name: '第一次创作', elementCount: 3 }, { canvasId: 3230, name: '默认画布', elementCount: 0 }] } });
  assert.match(list, /myreels_canvas\(list\) ✓ count=2/);
  assert.match(list, /"canvasId":3301/);
  assert.match(list, /"name":"第一次创作"/);

  const schema = renderCanvasResult('schema', { ok: true, data: { actions: [{ name: 'add' }, { name: 'run' }], note: 'n' } });
  assert.match(schema, /^myreels_canvas\(schema\) ✓\n/);
  assert.match(schema, /"name":"add"/);

  const big = renderCanvasResult('models', { ok: true, data: { count: 1, blob: 'x'.repeat(10000) } });
  assert.match(big, /\(truncated\)/);
  assert.ok(big.length < 6000);

  assert.equal(renderCanvasResult('read', null), 'myreels_canvas(read) ?');
  assert.equal(renderCanvasResult('doctor', { ok: true, data: {} }), 'myreels_canvas(doctor) ✓ ok');
});

test('sanitizeForOutput: 去掉 undefined/非有限数，确保 DSH 工具输出是 lossless JSON（run 确认错误 / models 等不再被拒）', () => {
  const input = {
    ok: false,
    error: { code: 10, message: 'confirm', reason: undefined },
    data: { submitId: 's1', estimatedCost: 21, estimateError: undefined, list: [1, undefined, NaN, Infinity], nested: { a: undefined, b: 'x' }, fn: () => {} },
  };
  const clean = sanitizeForOutput(input);
  assert.deepEqual(clean, {
    ok: false,
    error: { code: 10, message: 'confirm' },
    data: { submitId: 's1', estimatedCost: 21, list: [1, null, null, null], nested: { b: 'x' } },
  });
  const roundTrip = JSON.parse(JSON.stringify(clean));
  assert.deepEqual(roundTrip, clean);
  // render works on sanitized envelopes and still shows extra facts
  const text = renderCanvasResult('run', clean);
  assert.match(text, /submitId/);
  assert.match(text, /estimatedCost/);
});
