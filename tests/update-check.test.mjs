import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareSemver, pluginInstallInfo, refreshUpdateCheck, updateNoticeText, readUpdateCache } from '../lib/update-check.js';

/** 每个用例用独立缓存文件，绝不动真实用户状态目录。 */
function withTempCache(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'myreels-upd-'));
  const prev = process.env.MYREELS_UPDATE_CACHE_FILE;
  process.env.MYREELS_UPDATE_CACHE_FILE = join(dir, 'update-check.json');
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prev === undefined) delete process.env.MYREELS_UPDATE_CACHE_FILE;
      else process.env.MYREELS_UPDATE_CACHE_FILE = prev;
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

test('compareSemver：三段的比较', () => {
  assert.equal(compareSemver('0.2.0', '0.1.9'), 1);
  assert.equal(compareSemver('0.1.1', '0.1.1'), 0);
  assert.equal(compareSemver('0.1.0', '0.1.1'), -1);
});

test('pluginInstallInfo：能读到版本号与提交号', () => {
  const info = pluginInstallInfo();
  assert.ok(info.version && /\d+\.\d+\.\d+/.test(info.version));
  assert.ok(info.sha === '' || /^[0-9a-f]{4,}$/.test(info.sha));
});

test('GitHub API 不可达时退回 jsDelivr 比较版本号（国内网络场景）', async () => {
  await withTempCache(async () => {
  const realFetch = globalThis.fetch;
  const realVersion = pluginInstallInfo().version;
  const [major, minor, patch] = realVersion.split('.').map((n) => Number(n) || 0);
  const newer = `${major}.${minor}.${patch + 1}`;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('api.github.com') || u.includes('raw.githubusercontent.com')) throw new Error('blocked');
    if (u.includes('cdn.jsdelivr.net')) return { ok: true, status: 200, json: async () => ({ version: newer }) };
    throw new Error(`unexpected url ${u}`);
  };
  try {
    const r = await refreshUpdateCheck({ cfg: {}, force: true });
    assert.equal(r.source, 'jsdelivr');
    assert.equal(r.latestVersion, newer);
    assert.equal(r.updateAvailable, true);
    assert.ok(existsSync(process.env.MYREELS_UPDATE_CACHE_FILE), '缓存应写到临时文件');
    const saved = JSON.parse(readFileSync(process.env.MYREELS_UPDATE_CACHE_FILE, 'utf8'));
    assert.equal(saved.latestVersion, newer);
  } finally {
    globalThis.fetch = realFetch;
  }
  });
});

test('api 与 CDN 都不可达时记 error，不静默当成已最新', async () => {
  await withTempCache(async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const r = await refreshUpdateCheck({ cfg: {}, force: true });
    assert.ok(/不可达/.test(String(r.error)));
  } finally {
    globalThis.fetch = realFetch;
  }
  });
});

test('notice 文案：jsDelivr 兜底（无 sha）不出现「已到  v… / 落后 ?」', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  await withTempCache(async () => {
    const file = process.env.MYREELS_UPDATE_CACHE_FILE;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({
      checkedAt: Date.now(),
      repo: 'myreelsai/myreels-studio',
      branch: 'main',
      localVersion: '0.1.26',
      localSha: '8fb0e26',
      localBranch: 'main',
      latestSha: '',
      latestVersion: '0.1.27',
      behindBy: 0,
      updateAvailable: true,
      error: '',
      source: 'jsdelivr',
    }), 'utf8');
    assert.equal(readUpdateCache().latestVersion, '0.1.27');
    const text = updateNoticeText();
    assert.ok(text.includes('main 最新 v0.1.27'), text);
    assert.ok(!text.includes('已到  v'), text);
    assert.ok(!text.includes('落后 ?'), text);
    assert.ok(text.includes('重启 DeepSeek Harness'), text);
  });
});

test('notice 文案：GitHub 网络安装的版本更新提示同样保留重启提醒', async () => {
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { dirname } = await import('node:path');
  await withTempCache(async () => {
    const file = process.env.MYREELS_UPDATE_CACHE_FILE;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({
      checkedAt: Date.now(),
      repo: 'myreelsai/myreels-studio',
      branch: 'main',
      localVersion: '0.1.26',
      localSha: '',
      localBranch: '',
      latestSha: 'deadbeef',
      latestVersion: '0.1.27',
      behindBy: 0,
      updateAvailable: true,
      error: '',
      source: 'jsdelivr',
    }), 'utf8');
    const text = updateNoticeText();
    assert.ok(text.includes('在插件管理里更新/重装插件'), text);
    assert.ok(text.includes('重启 DeepSeek Harness'), text);
  });
});

test('远端版本读不到时记 error，不当成「已最新」', async () => {
  await withTempCache(async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/commits/')) return { ok: true, status: 200, json: async () => ({ sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }) };
      throw new Error('blocked');
    };
    try {
      const r = await refreshUpdateCheck({ cfg: {}, force: true });
      assert.equal(r.updateAvailable, false);
      assert.ok(/无法读取远端版本/.test(String(r.error)), r.error);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
