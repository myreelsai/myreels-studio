import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeCanvasWithMutations, verifyMutationsApplied } from '../lib/canvas/core/revision.js';
import { executeRestWrite } from '../lib/canvas/runtime/context.js';
import { CODES } from '../lib/canvas/core/errors.js';

const el = (id) => ({ id, type: 'text', position: { x: 0, y: 0 }, size: { width: 10, height: 10 }, rotation: 0, zIndex: 1 });

function mockApi(initialDoc, behavior = {}) {
  let serverDoc = JSON.parse(JSON.stringify(initialDoc));
  let rev = 5;
  let puts = 0;
  let conflictsLeft = behavior.conflicts || 0;
  const api = {
    async getCanvas() {
      return { canvasData: JSON.parse(JSON.stringify(serverDoc)), revision: rev, canvas: { id: 1 } };
    },
    async putCanvas({ canvasData }) {
      puts += 1;
      if (conflictsLeft > 0) {
        conflictsLeft -= 1;
        rev += 1;
        serverDoc.elements.push(el(`other-${puts}`));
        return { ok: false, status: 409, json: { errorCode: 'CANVAS_PROJECT_VERSION_CONFLICT' } };
      }
      if (behavior.failStatus) return { ok: false, status: behavior.failStatus, json: { success: false, message: 'fail' } };
      serverDoc = JSON.parse(JSON.stringify(canvasData));
      rev += 1;
      if (behavior.dropOnWrite) return { ok: false, status: 'ERR', json: null, text: 'net' };
      return { ok: true, status: 200, json: { success: true, data: { content_revision: rev } } };
    },
    stats: () => ({ puts, rev }),
  };
  return api;
}

test('writeCanvasWithMutations: 409 重读重放后成功，并回读校验', async () => {
  const api = mockApi({ elements: [el('a')] }, { conflicts: 2 });
  const mutations = [{ kind: 'add', element: el('b') }];
  const res = await writeCanvasWithMutations({
    api, id: 1, mutations, mutate: (doc) => ({ ...doc, elements: [...doc.elements, el('b')] }), maxAttempts: 3,
  });
  assert.equal(res.attempts, 3);
  assert.equal(api.stats().puts, 3);
  assert.ok(res.doc.elements.some((e) => e.id === 'b'));
  assert.ok(res.doc.elements.some((e) => e.id === 'other-2'), 'replayed on fresh doc');
});

test('writeCanvasWithMutations: 回读不一致 → CONFLICT(4) readback_mismatch', async () => {
  const api = mockApi({ elements: [el('a')] });
  // server silently drops our change (simulate lock-off lost write)
  api.putCanvas = async () => ({ ok: true, status: 200, json: { success: true, data: { content_revision: 6 } } });
  await assert.rejects(
    writeCanvasWithMutations({ api, id: 1, mutations: [{ kind: 'add', element: el('b') }], mutate: (doc) => ({ ...doc, elements: [...doc.elements, el('b')] }) }),
    (e) => e.code === CODES.CONFLICT && e.reason === 'readback_mismatch',
  );
});

test('writeCanvasWithMutations: 网络异常 → UNKNOWN(20)，不重发写请求', async () => {
  const api = mockApi({ elements: [] }, { dropOnWrite: true });
  await assert.rejects(
    writeCanvasWithMutations({ api, id: 1, mutate: (doc) => ({ ...doc, elements: [el('x')] }), mutations: [{ kind: 'add', element: el('x') }] }),
    (e) => e.code === CODES.UNKNOWN,
  );
});

test('executeRestWrite: writeEnabled=false → 13 write_disabled，无任何写入', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canvas-write-'));
  try {
    const api = mockApi({ elements: [] });
    const calls = [];
    const wrapped = { getCanvas: (...a) => { calls.push('get'); return api.getCanvas(...a); }, putCanvas: (...a) => { calls.push('put'); return api.putCanvas(...a); } };
    const ctx = {
      action: 'add', invocationId: 'inv',
      deps: {
        getConfig: () => ({ writeEnabled: false, lockRetries: 3 }),
        getAuthStatus: () => ({ isSubaccount: false, operatorKey: 'user:1' }),
        getCanvasRoot: () => root,
        getApiBase: () => 'http://localhost',
        getAuthToken: async () => 'tok',
        getPublicApiKey: () => '',
        now: () => '2026-01-01T00:00:00.000Z',
      },
    };
    await assert.rejects(
      executeRestWrite(ctx, { clients: { canvas: wrapped }, canvasId: 1, mutations: [{ kind: 'add', element: el('n') }] }),
      (e) => e.code === CODES.BLOCKED && e.reason === 'write_disabled',
    );
    assert.deepEqual(calls, []);
    // dryRun never needs writeEnabled and does not call PUT
    const dry = await executeRestWrite(ctx, { clients: { canvas: wrapped }, canvasId: 1, mutations: [{ kind: 'add', element: el('n') }], dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(calls, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('executeRestWrite: writeEnabled=true 时 PUT、备份、审计、返回 delivery=rest live=false', async () => {
  const root = mkdtempSync(join(tmpdir(), 'canvas-write-'));
  try {
    const api = mockApi({ elements: [el('a')] });
    const ctx = {
      action: 'add', invocationId: 'inv',
      deps: {
        getConfig: () => ({ writeEnabled: true, lockRetries: 3 }),
        getAuthStatus: () => ({ isSubaccount: false, operatorKey: 'user:1' }),
        getCanvasRoot: () => root,
        getApiBase: () => 'http://localhost',
        getAuthToken: async () => 'tok',
        getPublicApiKey: () => '',
        now: () => '2026-01-01T00:00:00.000Z',
      },
    };
    const res = await executeRestWrite(ctx, { clients: { canvas: api }, canvasId: 7, mutations: [{ kind: 'add', element: el('n') }] });
    assert.equal(res.delivery, 'rest');
    assert.equal(res.live, false);
    assert.equal(res.flushed, false);
    assert.equal(res.wsConnected, false);
    assert.equal(res.webClientsOnline, 0);
    assert.match(res.wsWarning, /REST/);
    assert.ok(res.backup && existsSync(res.backup));
    assert.ok(existsSync(join(root, '7', 'backups')));
    assert.ok(existsSync(join(root, '7', 'logs')));
    assert.equal(api.stats().puts, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verifyMutationsApplied: 简单校验 add/remove/update 标量', () => {
  const doc = { elements: [{ ...el('a'), opacity: 0.5 }] };
  assert.equal(verifyMutationsApplied(doc, [{ kind: 'update', elementId: 'a', patch: { opacity: 0.5 } }]), true);
  assert.equal(verifyMutationsApplied(doc, [{ kind: 'update', elementId: 'a', patch: { opacity: 0.9 } }]), false);
  assert.equal(verifyMutationsApplied(doc, [{ kind: 'remove', elementId: 'a' }]), false);
  assert.equal(verifyMutationsApplied(doc, [{ kind: 'add', element: el('a') }]), true);
  // runtime fields are stripped on readback -> must be ignored by verification
  assert.equal(verifyMutationsApplied({ elements: [{ ...el('a'), resultFilesReady: true }] }, [
    { kind: 'update', elementId: 'a', patch: { resultFilesReady: true, needsRetry: false, mediaUnavailableReason: null, isLoadingImage: false } },
  ]), true);
  assert.equal(verifyMutationsApplied({ elements: [{ ...el('a'), resultFilesReady: false }] }, [
    { kind: 'update', elementId: 'a', patch: { resultFilesReady: true } },
  ]), false);
  // geometry objects (position/size) are deep-compared so move/layout writes are truly verified
  const moved = { elements: [{ ...el('a'), position: { x: 50, y: 60 } }] };
  assert.equal(verifyMutationsApplied(moved, [{ kind: 'update', elementId: 'a', patch: { position: { x: 50, y: 60 } } }]), true);
  assert.equal(verifyMutationsApplied(moved, [{ kind: 'update', elementId: 'a', patch: { position: { x: 51, y: 60 } } }]), false);
  assert.equal(verifyMutationsApplied({ elements: [{ ...el('a'), size: { width: 100, height: 40 } }] }, [{ kind: 'update', elementId: 'a', patch: { size: { width: 100, height: 41 } } }]), false);
});
