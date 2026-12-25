import test from 'node:test';
import assert from 'node:assert/strict';
import { countRealtimeAudience, probeRealtimePresence } from '../lib/canvas/client/realtime-client.js';
import { preflightRealtimeAudience, wsOutputFields, WS_NO_WEBUI_WARNING, WS_REST_FALLBACK_WARNING } from '../lib/canvas/runtime/context.js';
import { renderCanvasResult } from '../lib/canvas/core/render.js';

test('countRealtimeAudience: 同时区分其他实时成员与真正在线的画布页面', () => {
  const members = [
    { client_id: 'self-agent-1', name: 'myreels-agent' },
    { client_id: 'other-agent-2', name: 'myreels-agent' },
    { client_id: 'sub-30', name: 'myreels / WshL', permission: 'edit' },
  ];
  const a = countRealtimeAudience(members, 'self-agent-1');
  assert.equal(a.othersOnline, 2);
  assert.equal(a.webClientsOnline, 1);
  assert.deepEqual(a.members.map((m) => m.clientId), ['other-agent-2', 'sub-30']);

  const onlyAgents = countRealtimeAudience([
    { client_id: 'probe-abc', name: 'myreels-agent-hint' },
    { client_id: 'myreels-agent-preflight-xyz', name: 'myreels-agent-preflight' },
  ], 'self');
  assert.equal(onlyAgents.othersOnline, 2);
  assert.equal(onlyAgents.webClientsOnline, 0);
});

test('probeRealtimePresence: 无效 canvasId 直接返回未连通，不做网络请求', async () => {
  const r = await probeRealtimePresence({ canvasId: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.wsConnected, false);
  assert.equal(r.mode, 'invalid_canvas');
});

test('preflightRealtimeAudience: 实时未启用时写入 REST 警告并可由 tool 输出字段读取', async () => {
  const ctx = {
    deps: {
      getConfig: () => ({ realtimeEnabled: false }),
      getRealtimeBaseUrl: () => 'https://api.myreels.tv',
      getPublicApiKey: () => '',
    },
  };
  const out = await preflightRealtimeAudience(ctx, { clients: { token: 'tok' }, canvasId: 3301 });
  assert.equal(out.wsConnected, false);
  assert.equal(out.webClientsOnline, 0);
  assert.equal(out.wsWarning, WS_REST_FALLBACK_WARNING);
  assert.deepEqual(wsOutputFields(ctx), {
    wsConnected: false,
    webClientsOnline: 0,
    othersOnline: 0,
    wsWarning: WS_REST_FALLBACK_WARNING,
  });
});

test('renderCanvasResult: 写结果与待确认错误都必须显式展示 wsWarning 和 WS 状态', () => {
  const updateText = renderCanvasResult('update', {
    ok: true,
    data: { canvasId: 3301, revision: 9, wsConnected: true, webClientsOnline: 0, othersOnline: 0, wsWarning: WS_NO_WEBUI_WARNING },
  });
  assert.match(updateText, /wsWarning=实时通道已连接/);
  assert.match(updateText, /wsConnected=true/);
  assert.match(updateText, /webClientsOnline=0/);

  const runText = renderCanvasResult('run', {
    ok: true,
    data: { canvasId: 3301, revision: 10, delivery: 'realtime', live: true, wsConnected: true, webClientsOnline: 1, othersOnline: 1 },
  });
  assert.match(runText, /wsConnected=true/);
  assert.match(runText, /webClientsOnline=1/);

  const confirmText = renderCanvasResult('run', {
    ok: false,
    error: { code: 10, message: '生成任务尚未确认：预估 11 点' },
    data: { estimatedCost: 11, submitId: 's1', wsConnected: true, webClientsOnline: 0, othersOnline: 0, wsWarning: WS_NO_WEBUI_WARNING },
  });
  assert.match(confirmText, /wsWarning=实时通道已连接/);
  assert.match(confirmText, /webClientsOnline=0/);
});
