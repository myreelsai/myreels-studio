import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeShareItem } from '../lib/canvas/actions/share.js';
import { createConfirmStore, canvasAdminConfirmStore, canvasShareConfirmStore } from '../lib/canvas/core/confirm.js';

test('normalizeShareItem：兼容 snake/camel 字段并归一化接收人与状态', () => {
  const item = normalizeShareItem({
    share_id: 88, source_project_id: 3301, source_canvas_name: '第一次创作', share_title: '分享标题',
    share_description: '描述', status: 'active', share_path: '/share/canvas/abc', share_url: 'https://www.myreels.tv/share/canvas/abc',
    expires_at: '2026-12-31T00:00:00.000Z', copied_file_count: 5,
    recipient_user_ids: [11, '12', 11],
    recipients: [{ user_id: 11, display_name: '张三', email: 'a@example.com' }, { id: 12, name: '李四' }],
  });
  assert.equal(item.shareId, 88);
  assert.equal(item.sourceProjectId, 3301);
  assert.equal(item.sourceCanvasName, '第一次创作');
  assert.equal(item.shareTitle, '分享标题');
  assert.equal(item.shareUrl, 'https://www.myreels.tv/share/canvas/abc');
  assert.equal(item.sharePath, '/share/canvas/abc');
  assert.equal(item.status, 'active');
  assert.equal(item.copiedFileCount, 5);
  assert.deepEqual(item.recipientUserIds, [11, 12, 11]);
  assert.equal(item.recipients[0].displayName, '张三');
  assert.equal(item.recipients[1].userId, 12);
  assert.equal(normalizeShareItem({ id: 0 }), null);
  assert.equal(normalizeShareItem(null), null);
});

test('createConfirmStore 支持对象字段比较且单次消费；admin/share stores 不互相串用', () => {
  const store = createConfirmStore({ compareKeys: ['action', 'canvasId', 'recipientUserIds'] });
  const payload = { action: 'share_create', canvasId: 3301, recipientUserIds: '1,2' };
  const { token } = store.issue(payload);
  assert.equal(store.verifyAndConsume(token, { ...payload, recipientUserIds: '1,3' }).ok, false);
  const { token: t2 } = store.issue(payload);
  assert.equal(store.verifyAndConsume(t2, payload).ok, true);
  assert.equal(store.verifyAndConsume(t2, payload).reason, 'not_found');

  const admin = canvasAdminConfirmStore.issue({ action: 'delete_canvas', canvasId: 3301, name: '第一次创作' });
  assert.equal(canvasAdminConfirmStore.verifyAndConsume(admin.token, { action: 'delete_canvas', canvasId: 3301, name: '另一张' }).reason, 'target_mismatch');
  const admin2 = canvasAdminConfirmStore.issue({ action: 'delete_canvas', canvasId: 3301, name: '第一次创作' });
  assert.equal(canvasAdminConfirmStore.verifyAndConsume(admin2.token, { action: 'delete_canvas', canvasId: 3301, name: '第一次创作' }).ok, true);
  assert.equal(canvasShareConfirmStore.verifyAndConsume(admin2.token, { action: 'delete_canvas', canvasId: 3301, name: '第一次创作' }).reason, 'not_found');
});
