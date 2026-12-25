import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveSubaccountPermission, createAllowed, parseMetadata } from '../lib/canvas/core/permission.js';
import { computeLayout } from '../lib/canvas/core/layout.js';

const meta = {
  canvasProjectGroups: {
    createEnabled: true,
    editAllEnabled: false,
    permissions: {
      '10': { permission: 'read', canvasOverrides: { '201': 'edit', '202': 'none' } },
      '11': { permission: 'edit', canvasOverrides: { '301': 'read' } },
      '12': { permission: 'none' },
    },
  },
};

test('resolveSubaccountPermission: 覆盖 > 组权限 > none', () => {
  assert.equal(resolveSubaccountPermission(meta, 10, 201), 'edit');
  assert.equal(resolveSubaccountPermission(meta, 10, 202), 'none');
  assert.equal(resolveSubaccountPermission(meta, 10, 203), 'read');
  assert.equal(resolveSubaccountPermission(meta, 11, 301), 'read');
  assert.equal(resolveSubaccountPermission(meta, 11, 302), 'edit');
  assert.equal(resolveSubaccountPermission(meta, 12, 1), 'none');
  assert.equal(resolveSubaccountPermission(meta, 99, 1), 'none');
  assert.equal(resolveSubaccountPermission(meta, 0, 201), 'none');
});

test('resolveSubaccountPermission: editAllEnabled 直接 edit；字符串 metadata 可解析', () => {
  assert.equal(resolveSubaccountPermission({ canvasProjectGroups: { editAllEnabled: true } }, 99, 999), 'edit');
  assert.equal(resolveSubaccountPermission(JSON.stringify(meta), 10, 202), 'none');
  const alt = { canvasProjectGroups: { permissions: { '5': 'read' } } };
  assert.equal(resolveSubaccountPermission(alt, 5, 88), 'read');
  assert.equal(resolveSubaccountPermission(null, 1, 2), 'none');
  assert.equal(parseMetadata('not json').canvasProjectGroups, undefined);
});

test('createAllowed: 仅 createEnabled===true 才允许', () => {
  assert.equal(createAllowed(meta), true);
  assert.equal(createAllowed({ canvasProjectGroups: { createEnabled: false } }), false);
  assert.equal(createAllowed(null), false);
});

test('computeLayout: 只排顶层非 connector，组内元素不动', () => {
  const elements = [
    { id: 'a', type: 'image', position: { x: 7, y: 7 }, size: { width: 100, height: 80 } },
    { id: 'b', type: 'image', position: { x: 0, y: 0 }, size: { width: 100, height: 80 } },
    { id: 'g', type: 'group', position: { x: 0, y: 0 }, size: { width: 50, height: 50 } },
    { id: 'child', type: 'image', parentGroupId: 'g', position: { x: 1, y: 2 }, size: { width: 10, height: 10 } },
    { id: 'k', type: 'connector', position: { x: 0, y: 0 }, size: { width: 0, height: 0 } },
  ];
  const grid = computeLayout(elements, { mode: 'grid', columns: 2, cellWidth: 200, cellHeight: 100, gap: 20 });
  assert.deepEqual(grid.map((u) => u.elementId), ['a', 'b', 'g']);
  assert.deepEqual(grid[0].position, { x: 0, y: 0 });
  assert.deepEqual(grid[1].position, { x: 220, y: 0 });
  assert.deepEqual(grid[2].position, { x: 0, y: 120 });
  const timeline = computeLayout(elements, { mode: 'timeline', cellWidth: 100, gap: 10 });
  assert.equal(timeline.length, 3);
  assert.deepEqual(timeline[2].position, { x: 260, y: 0 });
  const columns = computeLayout(elements, { mode: 'columns', cellWidth: 100, cellHeight: 50, gap: 10 });
  assert.deepEqual(columns.map((u) => u.elementId).sort(), ['a', 'b', 'g']);
});
