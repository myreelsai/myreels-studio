import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { ACTIONS, getAction, listActions } from '../lib/canvas/registry.js';

const ROOT = new URL('../lib/canvas/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.js')) out.push(p);
  }
  return out;
}

test('canvas 模块不 import 故事台/现有工具', () => {
  const files = walk(ROOT);
  assert.ok(files.length >= 10);
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const imp of imports) {
      assert.ok(!imp.includes('/story/'), `${relative(ROOT, f)} must not import story: ${imp}`);
      assert.ok(!imp.includes('/tools/'), `${relative(ROOT, f)} must not import tools: ${imp}`);
    }
  }
});

test('只有 deps.js 可 import 宿主基础设施；只有 client/http.js 直接 fetch', () => {
  const files = walk(ROOT);
  for (const f of files) {
    const rel = relative(ROOT, f).replace(/\\/g, '/');
    const src = readFileSync(f, 'utf8');
    const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const imp of imports) {
      if (!imp.startsWith('.')) continue; // package or builtin
      const target = resolve(dirname(f), imp).replace(/\\/g, '/');
      const root = ROOT.replace(/\\/g, '/');
      const insideCanvas = target.startsWith(root);
      if (!insideCanvas) {
        assert.equal(rel, 'deps.js', `${rel} imports host module ${imp}`);
      }
    }
    // client/http.js is the single-shot JSON helper; client/user-files-api.js additionally performs
    // binary transfer (presigned PUT / media download) with raw fetch. No other module may call fetch.
    if (rel !== 'client/http.js' && rel !== 'client/user-files-api.js') {
      assert.ok(!/\bfetch\s*\(/.test(src), `${rel} must not call fetch directly (use client/http.js)`);
    }
  }
});

test('registry: 已实现 action 完整声明 params，未知 action 返回 null', () => {
  const names = listActions().map((a) => a.name);
  for (const required of ['schema', 'doctor', 'resolve', 'list', 'read', 'show', 'snapshot', 'models', 'tools', 'jobs', 'updateCanvas', 'add', 'update', 'move', 'duplicate', 'delete', 'connect', 'group', 'layout']) {
    assert.ok(names.includes(required), `missing action ${required}`);
  }
  for (const a of ACTIONS) {
    assert.equal(typeof a.params, 'object');
    assert.equal(typeof a.summary, 'string');
    assert.equal(typeof a.reads, 'boolean');
    assert.equal(typeof a.writes, 'boolean');
    assert.equal(typeof a.destructive, 'boolean');
  }
  assert.equal(getAction('nope'), null);
  const del = getAction('delete');
  assert.equal(del.destructive, true);
  assert.equal(del.params.confirm.type, 'boolean');
});

test('canvas 模块源码不包含真实 token/密钥/内部脚本路径文案泄漏到公开 README 以外', () => {
  const files = walk(ROOT);
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    assert.ok(!/eyJ[A-Za-z0-9_-]{20,}\./.test(src), `${relative(ROOT, f)} looks like it contains a JWT`);
    assert.ok(!/sk-[A-Za-z0-9]{20,}/.test(src), `${relative(ROOT, f)} looks like it contains an API key`);
  }
});

test('module layering: core←client/store←runtime←actions 单向依赖，action 之间不互相依赖', () => {
  const files = walk(ROOT);
  const root = ROOT.replace(/\\/g, '/');
  const layerOf = (rel) => rel.split('/')[0];
  for (const f of files) {
    const rel = relative(ROOT, f).replace(/\\/g, '/');
    const src = readFileSync(f, 'utf8');
    const imports = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]).filter((i) => i.startsWith('.'));
    for (const imp of imports) {
      const target = relative(ROOT, resolve(dirname(f), imp)).replace(/\\/g, '/');
      if (!target.startsWith('..')) {
        const layer = layerOf(rel);
        const targetLayer = layerOf(target);
        if (rel.startsWith('core/')) {
          assert.equal(targetLayer, 'core', `${rel} (pure core) must not import ${target}`);
        } else if (rel.startsWith('store/')) {
          assert.ok(['store', 'core'].includes(targetLayer), `${rel} must not import ${target}`);
        } else if (rel.startsWith('client/')) {
          assert.ok(['client', 'core'].includes(targetLayer), `${rel} must not import ${target}`);
        } else if (rel.startsWith('runtime/')) {
          assert.ok(['runtime', 'client', 'core', 'store'].includes(targetLayer), `${rel} must not import ${target}`);
        } else if (rel.startsWith('actions/')) {
          // handlers are one-domain-per-file: no sibling action imports (no action → action coupling);
          // they may use core/*, client/*, store/* and only the shared runtime/context.js of runtime/
          assert.ok(['core', 'store', 'client', 'runtime'].includes(targetLayer) || target === 'registry.js', `${rel} must not import ${target}`);
          if (targetLayer === 'runtime') assert.equal(target, 'runtime/context.js', `${rel} must not import ${target}`);
        } else if (['registry.js', 'config.js'].includes(rel)) {
          assert.fail(`${rel} should stay dependency-free (imports ${imp})`);
        }
      } else if (rel === 'deps.js') {
        // host bridge may only import whitelisted host infrastructure
        const hostTarget = target.replace(/^\.\.\//, '');
        assert.ok(/^(config\.js|core\/[\w-]+\.js|storage\/layout\.js)$/.test(hostTarget), `deps.js imports unexpected host module ${imp}`);
      }
    }
  }
  // extras.js was split into one domain module per action family; context.js moved to runtime/
  assert.ok(!files.some((f) => /actions[\\/]extras\.js$/.test(f)), 'actions/extras.js should stay removed');
  assert.ok(!files.some((f) => /actions[\\/]context\.js$/.test(f)), 'actions/context.js should live in runtime/');
});
