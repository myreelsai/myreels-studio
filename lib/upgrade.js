/**
 * MyReels Studio 插件自升级。
 *
 * - 本地 Git 克隆（DSH 直接 link 或 junction 到 clone）：只允许在配置的发布分支上快进拉取；
 *   成功后通过 DSH HMR 的 profile recomposition 热替换已加载模块；版本升级后仍建议重启 DSH 确认完全生效。
 * - GitHub 网络安装（profile 里的独立拷贝，没有 .git）：无法 git pull，返回
 *   DSH plugin_manager 的 remove_bundle → install_bundle 步骤，由 agent 立即调用完成；
 *   安装完成后 DSH 自己热应用新包；版本升级后仍建议重启 DSH 确认完全生效。
 *
 * 不自动切换分支、不覆盖未提交修改、不直接改写 profile 里的包文件。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { writeFileSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pluginInstallInfo, compareSemver } from './update-check.js';
import { stateDir } from './core/state.js';

const execFileAsync = promisify(execFile);

export const PLUGIN_PACKAGE = '@myreels/myreels-studio';
export const DEFAULT_REPO = 'myreelsai/myreels-studio';
export const DEFAULT_BRANCH = 'main';
export const DEFAULT_RELOAD_DELAY_MS = 350;

/** 默认 git 执行器（可在测试中注入 mock）。 */
export async function runGit(args, cwd, { timeout = 60000 } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || error?.message || error || ''),
      code: error?.code,
      killed: Boolean(error?.killed),
    };
  }
}

/**
 * 解析 GitHub 仓库地址为 `owner/repo`（小写）。
 * 支持 https、ssh、git@github.com:owner/repo.git、github:owner/repo 形式。
 */
export function normalizeGitRepo(remote) {
  let text = String(remote || '').trim();
  if (!text) return '';
  text = text.replace(/^github:/i, '');
  const ssh = /^(?:ssh:\/\/)?(?:[^@/]+@)?github\.com[:/](.+)$/i.exec(text);
  if (ssh) text = ssh[1];
  else {
    const https = /^https?:\/\/(?:[^@/]+@)?github\.com\/(.+)$/i.exec(text);
    if (https) text = https[1];
  }
  text = text.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').replace(/\/+$/g, '');
  const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(text);
  return match ? `${match[1].toLowerCase()}/${match[2].toLowerCase()}` : '';
}

function targetRepoOf(config = {}) {
  const configured = String(config.updateRepo || '').trim();
  const slug = normalizeGitRepo(configured ? (configured.includes('/') && !configured.includes(':') && !configured.includes('.git') ? `https://github.com/${configured}` : configured) : DEFAULT_REPO);
  return slug || DEFAULT_REPO;
}

function targetBranchOf(config = {}) {
  return String(config.updateBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
}

function samePath(a, b) {
  const canonical = (value) => {
    // Windows 上 realpathSync 对同一目录可能返回 8.3 短路径（WANG-S~1）或长路径，
    // 两边格式不一致会误判成“不是插件根目录”；native 统一返回长路径。
    try { return realpathSync.native(value); } catch { /* fallthrough */ }
    try { return realpathSync(value); } catch { return resolve(value); }
  };
  const pa = canonical(a);
  const pb = canonical(b);
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}

function cleanGitError(result) {
  const text = String(result?.stderr || result?.stdout || '').trim();
  if (!text) return '未知错误';
  // git 报错里可能带 https://user:token@host 形式，去掉 userinfo 再展示
  return text.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1').replace(/\s+/g, ' ').slice(0, 400);
}

export async function readDiskVersion(root) {
  try {
    const json = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    return String(json?.version || '').trim();
  } catch {
    return '';
  }
}

export function writeReloadStatus(dir, record) {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'upgrade-status.json'), JSON.stringify({ at: new Date().toISOString(), ...record }, null, 2), 'utf8');
  } catch { /* 状态文件仅用于诊断，失败不影响升级 */ }
}

function resolveHmr(runtime) {
  const hmr = runtime?.hmr || (typeof runtime?.getHmr === 'function' ? runtime.getHmr() : null);
  return hmr && typeof hmr.runExclusive === 'function' && typeof hmr.reconcileProfile === 'function' ? hmr : null;
}

/**
 * 延迟触发 DSH HMR 的 profile recomposition：
 * 等工具结果先返回，再让 HMR 卸载旧插件实例、重新导入磁盘上的新模块。
 */
export function scheduleHmrReload({ hmr, delayMs = DEFAULT_RELOAD_DELAY_MS, stateDirPath = stateDir(), meta = {} } = {}) {
  if (!hmr || typeof hmr.runExclusive !== 'function' || typeof hmr.reconcileProfile !== 'function') return false;
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const result = await hmr.runExclusive(async () => {
          return await hmr.reconcileProfile();
        });
        const pending = Array.isArray(result?.pending) ? result.pending : [];
        const restartReason = result?.restartReason || '';
        const ok = !restartReason && pending.length === 0;
        writeReloadStatus(stateDirPath, {
          ok,
          stage: 'reload',
          ...(ok ? {} : { restartReason: String(restartReason || ''), pending: pending.map((item) => String(item?.url || item)) }),
          ...meta,
        });
      } catch (error) {
        writeReloadStatus(stateDirPath, { ok: false, stage: 'reload', error: String(error?.message || error), ...meta });
      }
    })();
  }, Math.max(0, Number(delayMs) || 0));
  if (timer && typeof timer.unref === 'function') timer.unref();
  return true;
}

/** 读远端默认分支的 package.json 版本（GitHub API 与 jsDelivr 并发，谁先返回用谁）。拿不到返回空串。 */
export async function fetchRemoteVersion({ repo = DEFAULT_REPO, branch = DEFAULT_BRANCH, fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  if (typeof fetchImpl !== 'function') return { version: '', sha: '' };
  const slug = normalizeGitRepo(repo) || DEFAULT_REPO;
  const headers = { 'User-Agent': 'myreels-studio-upgrade', Accept: 'application/vnd.github+json' };
  const getJson = async (url, useGithubHeaders = true) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { headers: useGithubHeaders ? headers : { 'User-Agent': headers['User-Agent'] }, signal: controller.signal });
      if (!res?.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const contentsPromise = getJson(`https://api.github.com/repos/${slug}/contents/package.json?ref=${encodeURIComponent(branch)}`);
  const cdnPromise = getJson(`https://cdn.jsdelivr.net/gh/${slug}@${encodeURIComponent(branch)}/package.json?t=${Math.floor(Date.now() / 3600000)}`, false);
  const contents = await contentsPromise;
  let version = '';
  if (contents?.content) {
    try {
      const parsed = JSON.parse(Buffer.from(String(contents.content).replace(/\n/g, ''), 'base64').toString('utf8'));
      version = String(parsed?.version || '').trim();
    } catch { /* ignore */ }
  }
  if (!version) {
    const cdn = await cdnPromise;
    version = String(cdn?.version || '').trim();
  }
  return { version, sha: '' };
}

export async function detectGitClone(root, git = runGit) {
  const inside = await git(['rev-parse', '--is-inside-work-tree'], root);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    const err = String(inside.stderr || '');
    const gitUnavailable = !inside.ok && (inside.code === 'ENOENT' || /ENOENT|not recognized|不是内部或外部命令/i.test(err));
    return { isGit: false, ...(gitUnavailable ? { gitUnavailable: true } : {}) };
  }
  const top = await git(['rev-parse', '--show-toplevel'], root);
  if (!top.ok || !top.stdout.trim()) return { isGit: false };
  if (!samePath(top.stdout.trim(), root)) return { isGit: false, nested: true, top: top.stdout.trim() };
  return { isGit: true, top: top.stdout.trim() };
}

function failure({ mode, error, ...extra }) {
  return { ok: false, mode, status: 'failed', error, message: error, ...extra };
}

async function upgradeGitClone({ root, loaded, config = {}, runtime = {}, git = runGit, scheduleReload = scheduleHmrReload, stateDirPath = stateDir(), delayMs = DEFAULT_RELOAD_DELAY_MS } = {}) {
  const branchTarget = targetBranchOf(config);
  const repoSlug = targetRepoOf(config);
  const branchRes = await git(['rev-parse', '--abbrev-ref', 'HEAD'], root);
  if (!branchRes.ok) {
    return failure({ mode: 'git', error: `无法读取当前 Git 分支：${cleanGitError(branchRes)}` });
  }
  const branch = branchRes.stdout.trim();
  if (!branch || branch === 'HEAD') {
    return failure({ mode: 'git', error: '当前处于 detached HEAD（可能是按 tag 安装的克隆）；不会自动切换分支，请切回发布分支后重试。', branch: '' });
  }
  if (branch !== branchTarget) {
    return failure({ mode: 'git', branch, error: `当前分支是 ${branch}，不是发布分支 ${branchTarget}；为避免误合并，不会自动切换或拉取。` });
  }
  // 用 git config 读「配置里的原始 URL」：git 的 url.<mirror>.insteadOf 会让 remote get-url 返回镜像地址，
  // 但那只是本机传输改写（如 GitHub 加速镜像），origin 本身仍是官方仓库。
  const remoteRes = await git(['config', '--get', 'remote.origin.url'], root);
  if (!remoteRes.ok) {
    return failure({ mode: 'git', branch, error: '没有找到 origin 远程仓库，未自动拉取。' });
  }
  const remote = remoteRes.stdout.trim();
  const remoteSlug = normalizeGitRepo(remote);
  const allowed = new Set([repoSlug, DEFAULT_REPO]);
  if (!remoteSlug || !allowed.has(remoteSlug)) {
    return failure({ mode: 'git', branch, error: `origin 不是官方仓库（${remoteSlug || remote || '未知地址'}），未自动拉取。` });
  }
  const dirty = await git(['status', '--porcelain', '--untracked-files=no'], root);
  if (!dirty.ok) {
    return failure({ mode: 'git', branch, error: `无法检查工作区状态：${cleanGitError(dirty)}` });
  }
  if (dirty.stdout.trim()) {
    return failure({ mode: 'git', branch, dirty: true, error: '本地有未提交的已跟踪文件修改，未自动拉取；请先处理本地改动（提交或暂存）后再升级。' });
  }
  const oldSha = (await git(['rev-parse', 'HEAD'], root)).stdout.trim();
  const oldDiskVersion = await readDiskVersion(root);
  const pull = await git(['pull', '--ff-only', 'origin', branch], root, { timeout: 90000 });
  if (!pull.ok) {
    return failure({ mode: 'git', branch, fromVersion: loaded?.version || '', fromSha: oldSha.slice(0, 7), error: `git pull 失败：${cleanGitError(pull)}` });
  }
  const newSha = (await git(['rev-parse', 'HEAD'], root)).stdout.trim();
  const newDiskVersion = await readDiskVersion(root);
  const fromVersion = String(loaded?.version || oldDiskVersion || '').trim();
  const toVersion = String(newDiskVersion || oldDiskVersion || '').trim();
  const hmr = resolveHmr(runtime);
  const meta = { fromVersion, toVersion, fromSha: oldSha.slice(0, 7), toSha: newSha.slice(0, 7), branch };
  let scheduled = false;
  let reloadError = '';
  if (hmr && typeof scheduleReload === 'function') {
    try {
      scheduled = Boolean(scheduleReload({ hmr, delayMs, stateDirPath, meta }));
    } catch (error) {
      reloadError = String(error?.message || error || '');
    }
  }
  const alreadyLatest = oldSha === newSha && (!oldDiskVersion || oldDiskVersion === newDiskVersion) && fromVersion === toVersion;
  if (scheduled) {
    return {
      ok: true,
      mode: 'git',
      status: 'reload_scheduled',
      fromVersion,
      toVersion,
      fromSha: oldSha.slice(0, 7),
      toSha: newSha.slice(0, 7),
      branch,
      alreadyLatest,
      reload: 'scheduled',
      message: alreadyLatest
        ? `已是最新版 v${toVersion || '?'}；已触发 DSH 热重载（若当前进程仍是旧代码会自动更新）；为保险起见，仍建议重启 DSH 确认完全生效。`
        : `已拉取最新代码 v${toVersion || '?'}（${newSha.slice(0, 7)}），已触发 DSH 热重载；为保险起见，版本升级后仍建议重启 DSH 确认完全生效。`,
    };
  }
  return {
    ok: true,
    mode: 'git',
    status: 'restart_required',
    fromVersion,
    toVersion,
    fromSha: oldSha.slice(0, 7),
    toSha: newSha.slice(0, 7),
    branch,
    alreadyLatest,
    reload: 'restart-required',
    ...(reloadError ? { error: `触发 DSH 热重载失败：${reloadError}` } : {}),
    message: reloadError
      ? `代码已更新到 v${toVersion || '?'}，但触发 DSH 热重载失败（${reloadError}）；请重启 DSH。`
      : (alreadyLatest
        ? '已是最新版，但当前 DSH 未启用 HMR（或不是 Desktop profile）；如需重新加载请重启 DSH。'
        : `代码已更新到 v${toVersion || '?'}，但当前 DSH 未启用 HMR（或不是 Desktop profile），需要重启 DSH 才能生效。`),
  };
}

async function planNetworkUpgrade({ loaded, config = {}, runtime = {}, fetchImpl = globalThis.fetch, gitUnavailable = false } = {}) {
  const repoSlug = targetRepoOf(config);
  const branch = targetBranchOf(config);
  const officialUrl = `https://github.com/${repoSlug}`;
  const fromVersion = String(loaded?.version || '').trim();
  const pm = runtime?.pluginManager || (typeof runtime?.getPluginManager === 'function' ? runtime.getPluginManager() : null);
  let bundle = null;
  let bundleError = '';
  if (pm && typeof pm.listBundles === 'function') {
    try {
      const list = await pm.listBundles({ names: [PLUGIN_PACKAGE] });
      bundle = Array.isArray(list) ? (list.find((item) => item?.name === PLUGIN_PACKAGE) || null) : null;
    } catch (error) {
      bundleError = String(error?.message || error || '');
    }
  }
  const source = String(bundle?.source || '');
  if (/^(link:|file:)/i.test(source)) {
    const gitHint = gitUnavailable ? '（当前进程找不到 git 命令）' : '（不是 Git 仓库）';
    return {
      ok: false,
      mode: 'local',
      status: 'local_non_git',
      error: '当前插件是本地链接/本地路径安装，但该目录不是 Git 仓库，无法自动 git pull。',
      message: `当前来源：${source}${gitHint}。请手动更新该本地目录，或改用官方 GitHub 安装/带 .git 的克隆后再使用一键升级。`,
      installTarget: officialUrl,
    };
  }
  const remote = await fetchRemoteVersion({ repo: repoSlug, branch, fetchImpl }).catch(() => ({ version: '', sha: '' }));
  if (remote.version && fromVersion && compareSemver(remote.version, fromVersion) <= 0) {
    return {
      ok: true,
      mode: 'network',
      status: 'up_to_date',
      fromVersion,
      toVersion: remote.version,
      alreadyLatest: true,
      reload: 'none',
      message: `当前已是最新版 v${fromVersion}。`,
    };
  }
  const steps = [
    `调用 plugin_manager：action="remove_bundle"，target="${PLUGIN_PACKAGE}"`,
    `调用 plugin_manager：action="install_bundle"，target="${officialUrl}"`,
  ];
  const sourceNote = bundle?.source ? `当前来源：${bundle.source}` : (bundleError ? `读取安装来源失败：${bundleError}` : '当前不是本地 Git 克隆（profile 独立拷贝）');
  return {
    ok: true,
    mode: 'network',
    status: 'needs_plugin_manager',
    needsPluginManager: true,
    action: 'plugin_manager_reinstall',
    packageName: PLUGIN_PACKAGE,
    installTarget: officialUrl,
    steps,
    fromVersion,
    toVersion: remote.version || '',
    reload: 'auto-after-reinstall',
    message: `${sourceNote}，无法直接 git pull。请立即按 steps 依次调用 DSH plugin_manager（用户无需任何操作）；安装完成后 DSH 会自动热应用新版；为保险起见，版本升级后仍建议重启 DSH 确认完全生效。若当前会话没有 plugin_manager 工具，请告知用户在 DSH 的「插件」页更新/重装 MyReels Studio（GitHub: ${officialUrl}）。`,
  };
}

export async function upgradePlugin({
  root = '',
  loaded = null,
  config = {},
  runtime = {},
  git = runGit,
  fetchImpl = globalThis.fetch,
  scheduleReload = scheduleHmrReload,
  stateDirPath = stateDir(),
  delayMs = DEFAULT_RELOAD_DELAY_MS,
} = {}) {
  const info = loaded && typeof loaded === 'object' ? loaded : pluginInstallInfo();
  const pluginRoot = String(root || info?.dir || '').trim();
  if (!pluginRoot) {
    return failure({ mode: 'unknown', error: '无法定位 MyReels Studio 插件安装目录。' });
  }
  const gitInfo = await detectGitClone(pluginRoot, git);
  if (gitInfo.isGit) {
    return upgradeGitClone({ root: pluginRoot, loaded: info, config, runtime, git, scheduleReload, stateDirPath, delayMs });
  }
  return planNetworkUpgrade({ loaded: info, config, runtime, fetchImpl, gitUnavailable: Boolean(gitInfo.gitUnavailable) });
}
