import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleProjectsFor } from '../lib/core/project-visibility.js';

test('个人账号：平台返回的项目全可见（即使没有 harnessOwnerKey）', () => {
  const projects = [
    { projectId: 'p1', ownerKey: '' },
    { projectId: 'p2', ownerKey: 'sub:30' },
  ];
  const out = visibleProjectsFor({ isSubaccount: false, ownerKey: 'user:100132', projects });
  assert.deepEqual(out.map((p) => p.projectId), ['p1', 'p2']);
});

test('子账号：只显示本地已接入或 ownerKey 属于自己的项目', () => {
  const projects = [
    { projectId: 'p1', ownerKey: '' },
    { projectId: 'p2', ownerKey: 'sub:30' },
    { projectId: 'p3', ownerKey: 'sub:1' },
  ];
  const out = visibleProjectsFor({
    isSubaccount: true,
    ownerKey: 'sub:30',
    projects,
    visibleProjectIds: new Set(['p1']),
  });
  assert.deepEqual(out.map((p) => p.projectId), ['p1', 'p2']);
});

test('空输入不炸', () => {
  assert.deepEqual(visibleProjectsFor({}), []);
  assert.deepEqual(visibleProjectsFor({ projects: null }), []);
});