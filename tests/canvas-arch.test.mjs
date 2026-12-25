import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { ACTIONS, listActions, getAction } from '../lib/canvas/registry.js';
import { CANVAS_HANDLERS } from '../lib/canvas/handlers.js';
import { normalizeActionArgs } from '../lib/canvas/core/invoke.js';

test('registry ↔ handlers 一致：每个已声明 action 都有函数实现，也没有未声明的 handler', () => {
  const declared = listActions().map((a) => a.name).sort();
  const implemented = Object.keys(CANVAS_HANDLERS).sort();
  assert.deepEqual(implemented, declared);
  for (const [name, fn] of Object.entries(CANVAS_HANDLERS)) {
    assert.equal(typeof fn, 'function', `handler for ${name} must be a function`);
  }
  for (const name of ['schema', 'help', 'doctor', 'ensure', 'default_canvas', 'versions', 'upload', 'download', 'sync_story', 'run', 'run_status', 'apply_result', 'tool', 'tool_status', 'jobs', 'snapshot']) {
    assert.ok(declared.includes(name), `missing action ${name}`);
  }
  for (const a of ACTIONS) {
    assert.equal(typeof a.name, 'string');
    assert.ok(['meta', 'read', 'write', 'generate'].includes(a.group), `${a.name} has unknown group ${a.group}`);
    assert.equal(typeof a.summary, 'string');
    assert.ok(a.summary.length > 4, `${a.name} needs a summary`);
    assert.equal(typeof a.params, 'object');
    assert.equal(typeof a.reads, 'boolean');
    assert.equal(typeof a.writes, 'boolean');
    assert.equal(typeof a.destructive, 'boolean');
  }
  assert.equal(getAction('default_canvas')?.writes, true);
  assert.equal(getAction('ensure')?.params.confirmToken?.type, 'string');
  assert.equal(getAction('default_canvas')?.params.canvasId?.required, true);
});

test('actions 目录按领域拆分：每个 action 家族一个文件，没有 extras/context 残留，共享层在 runtime/', () => {
  const root = new URL('../lib/canvas/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const expected = ['meta.js', 'read.js', 'write.js', 'generate.js', 'versions.js', 'upload.js', 'download.js', 'sync-story.js', 'ensure.js', 'default-canvas.js'];
  for (const f of expected) assert.ok(existsSync(`${root}actions/${f}`), `missing actions/${f}`);
  assert.equal(existsSync(`${root}actions/extras.js`), false, 'actions/extras.js should be split/removed');
  assert.equal(existsSync(`${root}actions/context.js`), false, 'actions/context.js should live in runtime/');
  for (const f of ['runtime/context.js', 'client/canvas-bindings.js', 'core/confirm.js', 'core/tools.js', 'core/invoke.js', 'handlers.js']) {
    assert.ok(existsSync(`${root}${f}`), `missing ${f}`);
  }
});

test('tool.js: DSH defineTool 要求 object schema 显式声明 additionalProperties（缺失会导致整块工具注册失败）', () => {
  const src = readFileSync(new URL('../lib/canvas/tool.js', import.meta.url), 'utf8');
  // params parameter: object with additionalProperties: true (checked by dsh-tools compileValueSchema at defineTool time)
  assert.match(src, /params:\s*\{\s*type:\s*'object'[^}]*additionalProperties:\s*true/, "parameters.params must be { type: 'object', additionalProperties: true, ... }");
  // output schema: object with additionalProperties: true
  assert.match(src, /schema:\s*\{\s*type:\s*'object'[^}]*additionalProperties:\s*true/);
  // params description must stay before/after additionalProperties; both keys present in the same object literal
  const m = src.match(/params:\s*\{([^}]*)\}/);
  assert.ok(m && /type:\s*'object'/.test(m[1]) && /additionalProperties:\s*true/.test(m[1]));
});

test('normalizeActionArgs: 默认 schema、params 不被修改、顶层公共字段并入 params（params 优先）', () => {
  // defaults
  assert.deepEqual(normalizeActionArgs(undefined), { action: 'schema', params: {}, runId: '', canvasId: 0 });
  assert.equal(normalizeActionArgs({ action: '  help ' }).action, 'help');
  // params copied (not mutated), non-object params ignored
  const raw = { action: 'add', params: { type: 'text', canvasId: 3230 } };
  const r = normalizeActionArgs(raw);
  assert.deepEqual(r.params, { type: 'text', canvasId: 3230 });
  assert.notEqual(r.params, raw.params);
  assert.equal(r.canvasId, 3230);
  assert.deepEqual(normalizeActionArgs({ action: 'list', params: ['bad'] }).params, {});
  // top-level elementId / canvasId / projectId / runId merged when missing in params
  const r2 = normalizeActionArgs({ action: 'ensure', runId: ' r1 ', projectId: 'p1', canvasId: 3230, elementId: 'el-1', params: { forceNew: true } });
  assert.equal(r2.runId, 'r1');
  assert.equal(r2.canvasId, 3230);
  assert.deepEqual(r2.params, { forceNew: true, elementId: 'el-1', canvasId: 3230, projectId: 'p1', runId: 'r1' });
  // params wins over top-level
  const r3 = normalizeActionArgs({ action: 'ensure', runId: 'top', projectId: 'top', canvasId: 111, params: { runId: 'inner', projectId: 'inner', canvasId: 222 } });
  assert.equal(r3.runId, 'inner');
  assert.equal(r3.canvasId, 222);
  assert.deepEqual(r3.params, { runId: 'inner', projectId: 'inner', canvasId: 222 });
  // invalid/negative canvasId becomes 0; float truncated
  assert.equal(normalizeActionArgs({ action: 'read', canvasId: -5 }).canvasId, 0);
  assert.equal(normalizeActionArgs({ action: 'read', canvasId: 12.9 }).canvasId, 12);
  assert.equal(normalizeActionArgs({ action: 'read', canvasId: 'abc' }).canvasId, 0);
});

test('host index: 画布工具注册必须接入 run 归属校验与 Agent 上下文 hooks', () => {
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(src, /import\s*\{\s*createCanvasHostHooks\s*\}\s*from\s*'\.\/canvas-host-hooks\.js'/);
  assert.match(src, /createCanvasHostHooks\(\{\s*readRunState,\s*authStatus,\s*localRunVisible,\s*toolExecutionStorage,\s*pluginTaskTitle\s*\}\)/);
  const m = src.match(/registerCanvas\(\{([\s\S]*?)\}\);/);
  assert.ok(m, 'registerCanvas call not found');
  assert.match(m[1], /hooks:\s*createCanvasHostHooks/);
});
