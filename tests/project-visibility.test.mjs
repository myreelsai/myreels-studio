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

test('子账号：隐藏 ownerKey 明确属于别的操作者的项目，历史项目（无 ownerKey）可见', () => {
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

test('子账号 + 新客户端（本地没有 run）：历史项目仍可见，不会一登录就报“一个都看不到”', () => {
  const projects = [
    { projectId: 'p1', ownerKey: '' },
    { projectId: 'p2', ownerKey: '' },
    { projectId: 'p4', ownerKey: 'sub:1' },
  ];
  const out = visibleProjectsFor({ isSubaccount: true, ownerKey: 'sub:27', projects, visibleProjectIds: new Set() });
  assert.deepEqual(out.map((p) => p.projectId), ['p1', 'p2']);
});

test('子账号：别的子账号的项目一律隐藏（明确归属）', () => {
  const projects = [
    { projectId: 'p3', ownerKey: 'sub:1' },
    { projectId: 'p5', ownerKey: 'sub:9' },
  ];
  const out = visibleProjectsFor({ isSubaccount: true, ownerKey: 'sub:30', projects, visibleProjectIds: new Set() });
  assert.deepEqual(out.map((p) => p.projectId), []);
});

test('子账号：同一租户主账号（user:<tenantUserId>）的项目可见——主/子账号来回切不互相藏', () => {
  const projects = [
    { projectId: 'p1', ownerKey: 'user:100081' },
    { projectId: 'p2', ownerKey: 'sub:30' },
    { projectId: 'p6', ownerKey: 'user:999' },
  ];
  const out = visibleProjectsFor({
    isSubaccount: true,
    ownerKey: 'sub:30',
    tenantUserId: '100081',
    projects,
    visibleProjectIds: new Set(),
  });
  assert.deepEqual(out.map((p) => p.projectId), ['p1', 'p2']);
});

test('主账号登录：子账号建的项目也不藏（同一租户来回切）', () => {
  const projects = [
    { projectId: 'p2', ownerKey: 'sub:30' },
    { projectId: 'p6', ownerKey: 'user:999' },
  ];
  const out = visibleProjectsFor({ isSubaccount: false, ownerKey: 'user:100081', tenantUserId: '100081', projects });
  assert.deepEqual(out.map((p) => p.projectId), ['p2', 'p6']);
});

test('空输入不炸', () => {
  assert.deepEqual(visibleProjectsFor({}), []);
  assert.deepEqual(visibleProjectsFor({ projects: null }), []);
});
