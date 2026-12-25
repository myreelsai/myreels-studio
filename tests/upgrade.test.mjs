import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  upgradePlugin,
  scheduleHmrReload,
  normalizeGitRepo,
  DEFAULT_RELOAD_DELAY_MS,
  PLUGIN_PACKAGE,
} from '../lib/upgrade.js';
import { PLUGIN_VERSION } from '../lib/version.js';

function makePluginDir(version = '0.1.47') {
  const dir = mkdtempSync(join(tmpdir(), 'myreels-upgrade-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: PLUGIN_PACKAGE, version }, null, 2), 'utf8');
  return dir;
}

function mockGit(handler) {
  const calls = [];
  const git = async (args, cwd, options) => {
    calls.push({ args, cwd, options });
    const result = handler(args.join(' '), args, cwd, options);
    if (result === undefined) return { ok: false, stdout: '', stderr: `unexpected git: ${args.join(' ')}` };
    if (typeof result === 'string') return { ok: true, stdout: result, stderr: '' };
    return result;
  };
  git.calls = calls;
  return git;
}

function baseGitMock(root, overrides = {}) {
  let headCall = 0;
  const handler = (key) => {
    if (key in overrides) {
      const value = overrides[key];
      return typeof value === 'function' ? value() : value;
    }
    if (key === 'rev-parse --is-inside-work-tree') return 'true\n';
    if (key === 'rev-parse --show-toplevel') return `${root}\n`;
    if (key === 'rev-parse --abbrev-ref HEAD') return 'main\n';
    if (key === 'config --get remote.origin.url') return 'https://github.com/myreelsai/myreels-studio.git\n';
    if (key === 'status --porcelain --untracked-files=no') return '';
    if (key === 'rev-parse HEAD') {
      headCall += 1;
      return headCall === 1 ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n' : 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n';
    }
    if (key === 'pull --ff-only origin main') return { ok: true, stdout: 'Updated\n', stderr: '' };
    return undefined;
  };
  return mockGit(handler);
}

test('normalizeGitRepo supports https/ssh/github shorthand and rejects non-GitHub URLs', () => {
  assert.equal(normalizeGitRepo('https://github.com/myreelsai/myreels-studio.git'), 'myreelsai/myreels-studio');
  assert.equal(normalizeGitRepo('https://github.com/myreelsai/myreels-studio/'), 'myreelsai/myreels-studio');
  assert.equal(normalizeGitRepo('git@github.com:myreelsai/myreels-studio.git'), 'myreelsai/myreels-studio');
  assert.equal(normalizeGitRepo('ssh://git@github.com/myreelsai/myreels-studio.git'), 'myreelsai/myreels-studio');
  assert.equal(normalizeGitRepo('github:myreelsai/myreels-studio'), 'myreelsai/myreels-studio');
  assert.equal(normalizeGitRepo('myreelsai/myreels-studio'), 'myreelsai/myreels-studio');
  assert.equal(normalizeGitRepo('https://gitlab.com/someone/other.git'), '');
});

test('lib/version.js stays in sync with package.json version (needed for hot-reload version capture)', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(PLUGIN_VERSION, pkg.version);
});

test('git clone upgrade pulls latest commit, updates version and schedules HMR reload', async () => {
  const root = makePluginDir('0.1.47');
  const stateDir = mkdtempSync(join(tmpdir(), 'myreels-upgrade-state-'));
  try {
    const git = baseGitMock(root, {
      'pull --ff-only origin main': () => {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: PLUGIN_PACKAGE, version: '0.1.48' }), 'utf8');
        return { ok: true, stdout: 'Updated\n', stderr: '' };
      },
    });
    const reloads = [];
    const hmr = {
      marker: 'fake-hmr',
      async runExclusive(operation) { return await operation(); },
      async reconcileProfile() { return { warnings: [], pending: [] }; },
    };
    const result = await upgradePlugin({
      root,
      loaded: { version: '0.1.46', dir: root },
      config: {},
      runtime: { hmr },
      git,
      scheduleReload: (payload) => {
        reloads.push(payload);
        return true;
      },
      stateDirPath: stateDir,
    });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'git');
    assert.equal(result.status, 'reload_scheduled');
    assert.equal(result.fromVersion, '0.1.46');
    assert.equal(result.toVersion, '0.1.48');
    assert.equal(result.fromSha, 'aaaaaaa');
    assert.equal(result.toSha, 'bbbbbbb');
    assert.equal(result.reload, 'scheduled');
    assert.equal(result.alreadyLatest, false);
    assert.ok(result.message.includes('重启 DSH'), result.message);
    assert.equal(reloads.length, 1);
    assert.equal(reloads[0].hmr, hmr);
    assert.equal(reloads[0].delayMs, DEFAULT_RELOAD_DELAY_MS);
    assert.equal(reloads[0].meta.fromVersion, '0.1.46');
    assert.equal(reloads[0].meta.toVersion, '0.1.48');
    const pull = git.calls.find((call) => call.args[0] === 'pull');
    assert.deepEqual(pull.args, ['pull', '--ff-only', 'origin', 'main']);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('git clone upgrade still schedules a reload when already at latest (may refresh stale loaded code)', async () => {
  const root = makePluginDir('0.1.48');
  try {
    let pulls = 0;
    const git = baseGitMock(root, {
      'rev-parse HEAD': () => 'cccccccccccccccccccccccccccccccccccccccc\n',
      'pull --ff-only origin main': () => { pulls += 1; return { ok: true, stdout: 'Already up to date.\n', stderr: '' }; },
    });
    const reloads = [];
    const result = await upgradePlugin({
      root,
      loaded: { version: '0.1.48', dir: root },
      runtime: { hmr: { async runExclusive(operation) { return await operation(); }, async reconcileProfile() { return {}; } } },
      git,
      scheduleReload: (payload) => { reloads.push(payload); return true; },
    });
    assert.equal(result.ok, true);
    assert.equal(result.alreadyLatest, true);
    assert.equal(result.status, 'reload_scheduled');
    assert.equal(result.reload, 'scheduled');
    assert.equal(pulls, 1);
    assert.equal(reloads.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git clone upgrade refuses dirty worktree and does not pull or reload', async () => {
  const root = makePluginDir('0.1.47');
  try {
    const git = baseGitMock(root, { 'status --porcelain --untracked-files=no': ' M lib/upgrade.js\n' });
    let reloaded = false;
    const result = await upgradePlugin({
      root,
      loaded: { version: '0.1.47', dir: root },
      runtime: { hmr: { fake: true } },
      git,
      scheduleReload: () => { reloaded = true; return true; },
    });
    assert.equal(result.ok, false);
    assert.equal(result.dirty, true);
    assert.equal(git.calls.some((call) => call.args[0] === 'pull'), false);
    assert.equal(reloaded, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git clone upgrade refuses non-release branch, non-official remote and detached HEAD', async () => {
  const root = makePluginDir('0.1.47');
  try {
    for (const overrides of [
      { 'rev-parse --abbrev-ref HEAD': 'feature/canvas\n' },
      { 'config --get remote.origin.url': 'https://github.com/someone/fork.git\n' },
      { 'rev-parse --abbrev-ref HEAD': 'HEAD\n' },
    ]) {
      const git = baseGitMock(root, overrides);
      const result = await upgradePlugin({
        root,
        loaded: { version: '0.1.47', dir: root },
        runtime: { hmr: { fake: true } },
        git,
        scheduleReload: () => { throw new Error('should not reload'); },
      });
      assert.equal(result.ok, false);
      assert.equal(result.status, 'failed');
      assert.equal(git.calls.some((call) => call.args[0] === 'pull'), false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git clone upgrade reports pull failure without scheduling reload', async () => {
  const root = makePluginDir('0.1.47');
  try {
    const git = baseGitMock(root, {
      'pull --ff-only origin main': () => ({ ok: false, stdout: '', stderr: 'fatal: Not possible to fast-forward\n' }),
    });
    let reloaded = false;
    const result = await upgradePlugin({
      root,
      loaded: { version: '0.1.47', dir: root },
      runtime: { hmr: { fake: true } },
      git,
      scheduleReload: () => { reloaded = true; return true; },
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /git pull 失败/);
    assert.equal(reloaded, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git clone upgrade reports restart-required when DSH HMR is unavailable', async () => {
  const root = makePluginDir('0.1.47');
  try {
    const git = baseGitMock(root, {
      'pull --ff-only origin main': () => {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: PLUGIN_PACKAGE, version: '0.1.48' }), 'utf8');
        return { ok: true, stdout: 'Updated\n', stderr: '' };
      },
    });
    const result = await upgradePlugin({
      root,
      loaded: { version: '0.1.47', dir: root },
      runtime: {},
      git,
      scheduleReload: () => { throw new Error('should not reload'); },
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'restart_required');
    assert.equal(result.reload, 'restart-required');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('git clone upgrade reports restart-required (not a thrown tool error) when scheduling HMR reload throws', async () => {
  const root = makePluginDir('0.1.47');
  try {
    const git = baseGitMock(root, {
      'pull --ff-only origin main': () => {
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: PLUGIN_PACKAGE, version: '0.1.48' }), 'utf8');
        return { ok: true, stdout: 'Updated\n', stderr: '' };
      },
    });
    const result = await upgradePlugin({
      root,
      loaded: { version: '0.1.47', dir: root },
      runtime: { hmr: { async runExclusive(fn) { return await fn(); }, async reconcileProfile() { return {}; } } },
      git,
      scheduleReload: () => { throw new Error('timer unavailable'); },
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'restart_required');
    assert.match(result.error, /timer unavailable/);
    assert.match(result.message, /请重启 DSH/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('network install (no .git) returns DSH plugin_manager reinstall steps and no git pull', async () => {
  const root = makePluginDir('0.1.47');
  try {
    const git = mockGit(() => ({ ok: false, stdout: '', stderr: 'not a git repository' }));
    const pm = {
      listBundles: async ({ names }) => {
        assert.deepEqual(names, [PLUGIN_PACKAGE]);
        return [{ name: PLUGIN_PACKAGE, source: 'github:myreelsai/myreels-studio', enabled: true, installed: true, removable: true }];
      },
    };
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/commits/')) return { ok: true, json: async () => ({ sha: 'd'.repeat(40) }) };
      if (u.includes('/contents/package.json')) {
        return { ok: true, json: async () => ({ content: Buffer.from(JSON.stringify({ version: '0.1.48' })).toString('base64') }) };
      }
      return { ok: false };
    };
    const result = await upgradePlugin({
      root,
      loaded: { version: '0.1.47', dir: root },
      runtime: { pluginManager: pm, hmr: { fake: true } },
      git,
      fetchImpl,
      scheduleReload: () => { throw new Error('should not schedule direct HMR reload for network mode'); },
    });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'network');
    assert.equal(result.status, 'needs_plugin_manager');
    assert.equal(result.needsPluginManager, true);
    assert.equal(result.action, 'plugin_manager_reinstall');
    assert.equal(result.installTarget, 'https://github.com/myreelsai/myreels-studio');
    assert.equal(result.fromVersion, '0.1.47');
    assert.equal(result.toVersion, '0.1.48');
    assert.ok(result.steps[0].includes('remove_bundle'));
    assert.ok(result.steps[1].includes('install_bundle'));
    assert.ok(result.message.includes('plugin_manager'));
    assert.ok(result.message.includes('重启 DSH'), result.message);
    assert.equal(git.calls.some((call) => call.args[0] === 'pull'), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('network install reports up_to_date when remote version is not newer', async () => {
  const root = makePluginDir('0.1.47');
  try {
    const git = mockGit(() => ({ ok: false, stdout: '', stderr: 'not a git repository' }));
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/commits/')) return { ok: true, json: async () => ({ sha: 'e'.repeat(40) }) };
      if (u.includes('/contents/package.json')) {
        return { ok: true, json: async () => ({ content: Buffer.from(JSON.stringify({ version: '0.1.47' })).toString('base64') }) };
      }
      return { ok: false };
    };
    const result = await upgradePlugin({
      root,
      loaded: { version: '0.1.47', dir: root },
      runtime: { pluginManager: { listBundles: async () => [{ name: PLUGIN_PACKAGE, source: 'github:myreelsai/myreels-studio' }] } },
      git,
      fetchImpl,
    });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'network');
    assert.equal(result.status, 'up_to_date');
    assert.equal(result.alreadyLatest, true);
    assert.equal(result.reload, 'none');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('local non-git link install is refused instead of being silently replaced by a GitHub install', async () => {
  const root = makePluginDir('0.1.47');
  try {
    const git = mockGit(() => ({ ok: false, stdout: '', stderr: 'not a git repository' }));
    const result = await upgradePlugin({
      root,
      loaded: { version: '0.1.47', dir: root },
      runtime: { pluginManager: { listBundles: async () => [{ name: PLUGIN_PACKAGE, source: 'link:D:\\plugins\\myreels-studio-dev' }] } },
      git,
      fetchImpl: async (url) => {
        if (String(url).includes('/contents/package.json')) {
          return { ok: true, json: async () => ({ content: Buffer.from(JSON.stringify({ version: '0.1.48' })).toString('base64') }) };
        }
        return { ok: false };
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.mode, 'local');
    assert.equal(result.status, 'local_non_git');
    assert.equal(result.needsPluginManager, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scheduleHmrReload runs reconcileProfile inside runExclusive and records success/failure status', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'myreels-upgrade-status-'));
  try {
    const calls = [];
    const okHmr = {
      async runExclusive(operation) {
        calls.push('exclusive');
        return await operation();
      },
      async reconcileProfile() {
        calls.push('reconcile');
        return { warnings: [], pending: [] };
      },
    };
    assert.equal(scheduleHmrReload({ hmr: okHmr, delayMs: 0, stateDirPath: stateDir, meta: { fromVersion: '0.1.47', toVersion: '0.1.48' } }), true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(calls, ['exclusive', 'reconcile']);
    const okStatus = JSON.parse(readFileSync(join(stateDir, 'upgrade-status.json'), 'utf8'));
    assert.equal(okStatus.ok, true);
    assert.equal(okStatus.stage, 'reload');
    assert.equal(okStatus.toVersion, '0.1.48');

    const badHmr = {
      async runExclusive(operation) {
        return await operation();
      },
      async reconcileProfile() {
        throw new Error('boom');
      },
    };
    scheduleHmrReload({ hmr: badHmr, delayMs: 0, stateDirPath: stateDir, meta: { fromVersion: '0.1.47', toVersion: '0.1.48' } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const badStatus = JSON.parse(readFileSync(join(stateDir, 'upgrade-status.json'), 'utf8'));
    assert.equal(badStatus.ok, false);
    assert.equal(badStatus.stage, 'reload');
    assert.match(badStatus.error, /boom/);

    const pendingHmr = {
      async runExclusive(operation) { return await operation(); },
      async reconcileProfile() { return { warnings: [], pending: [{ url: 'file:///pending.js' }] }; },
    };
    scheduleHmrReload({ hmr: pendingHmr, delayMs: 0, stateDirPath: stateDir, meta: { fromVersion: '0.1.47', toVersion: '0.1.48' } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    const pendingStatus = JSON.parse(readFileSync(join(stateDir, 'upgrade-status.json'), 'utf8'));
    assert.equal(pendingStatus.ok, false);
    assert.deepEqual(pendingStatus.pending, ['file:///pending.js']);

    assert.equal(scheduleHmrReload({ hmr: null }), false);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('版本更新横幅/提示保留重启提醒（即使 myreels_upgrade 支持热重载）', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.ok(client.includes('请更新插件后重启 DSH'));
});
