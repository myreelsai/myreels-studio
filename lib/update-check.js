/**
 * 插件版本检查：对比本地 checkout 与 GitHub 默认分支，落后时提示用户更新。
 *
 * - 本地：package.json 版本 + git HEAD / 分支
 * - 远端：GitHub API 取 updateBranch（默认 main）最新提交，再 compare 得 behind_by
 * - 结果写缓存（默认 6 小时），网络失败保留旧缓存，不阻断任何功能
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stateDir } from './core/state.js';
import { PLUGIN_VERSION } from './version.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(HERE, '..');
const DEFAULT_TTL_MS = 6 * 3600 * 1000;

// 模块加载时记录一次：展示的是「当前进程实际加载的代码版本」，不是磁盘上 package.json 的实时值。
// 否则 git pull 后尚未重启/热重载时，面板/env_check 会误报已是最新版本。
// 版本来自 lib/version.js；每次发版该文件随版本变化，DSH HMR 会连同本模块一起重新加载。
const LOADED_VERSION = PLUGIN_VERSION;
// 只有插件根目录自身是 Git 仓库时才读取 HEAD；避免把父目录（如用户把 profile 或主目录纳入 git）的提交误当成插件版本。
const LOADED_GIT = (() => {
  if (!existsSync(join(PLUGIN_ROOT, '.git'))) return { sha: '', branch: '' };
  try {
    return {
      sha: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: PLUGIN_ROOT, encoding: 'utf8' }).trim(),
      branch: execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: PLUGIN_ROOT, encoding: 'utf8' }).trim(),
    };
  } catch {
    return { sha: '', branch: '' };
  }
})();

export function pluginInstallInfo() {
  return { version: LOADED_VERSION, sha: LOADED_GIT.sha, branch: LOADED_GIT.branch, dir: PLUGIN_ROOT };
}

export function updateCachePath() {
  // 测试用覆盖：避免单测写到真实用户状态目录（曾污染过面板的更新提示）
  const override = String(process.env.MYREELS_UPDATE_CACHE_FILE || '').trim();
  if (override) return override;
  return join(stateDir(), 'update-check.json');
}

export function readUpdateCache() {
  try {
    return JSON.parse(readFileSync(updateCachePath(), 'utf8'));
  } catch {
    return null;
  }
}

function writeUpdateCache(data) {
  try {
    mkdirSync(dirname(updateCachePath()), { recursive: true });
    writeFileSync(updateCachePath(), JSON.stringify(data, null, 2), 'utf8');
  } catch { /* ignore */ }
}

function githubHeaders() {
  const headers = { 'User-Agent': 'myreels-studio-update-check', Accept: 'application/vnd.github+json' };
  return headers;
}

async function githubJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url, { headers: githubHeaders(), signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** jsDelivr CDN 兜底：GitHub API 被墙/超时时，仍能拿到 main 分支的 package.json。 */
async function readVersionViaCdn(repo, branch) {
  const url = `https://cdn.jsdelivr.net/gh/${repo}@${encodeURIComponent(branch)}/package.json`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(`${url}?t=${Math.floor(Date.now() / 3600000)}`);
      if (!res.ok) return '';
      const json = await res.json();
      return String(json?.version || '');
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return '';
  }
}

/** 真正去 GitHub 查一次并更新缓存。返回最新缓存。 */
export async function refreshUpdateCheck({ cfg = {}, force = false } = {}) {
  const repo = String(cfg.updateRepo || 'myreelsai/myreels-studio');
  const branch = String(cfg.updateBranch || 'main');
  const ttlMs = Number(cfg.updateCheckTtlHours || 6) * 3600 * 1000 || DEFAULT_TTL_MS;
  const local = pluginInstallInfo();
  const cached = readUpdateCache();
  if (!force && cached && cached.localSha === local.sha && cached.localVersion === local.version && Date.now() - Number(cached.checkedAt || 0) < ttlMs) {
    return cached;
  }
  const data = {
    checkedAt: Date.now(),
    repo,
    branch,
    localVersion: local.version,
    localSha: local.sha,
    localBranch: local.branch,
    latestSha: '',
    latestVersion: '',
    behindBy: 0,
    aheadBy: 0,
    updateAvailable: false,
    error: '',
  };
  const commit = await githubJson(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`);
  if (!commit || !commit.sha) {
    // GitHub API 不可达（常见于国内网络）：退回 jsDelivr 只比版本号
    const cdnVersion = await readVersionViaCdn(repo, branch);
    if (cdnVersion) {
      data.latestVersion = cdnVersion;
      data.latestSha = '';
      data.source = 'jsdelivr';
      data.updateAvailable = compareSemver(cdnVersion, local.version) > 0;
      writeUpdateCache(data);
      return data;
    }
    data.error = '无法访问 GitHub（api.github.com 与 jsDelivr 都不可达）';
    // 保留旧结果，避免一次网络抖动让提示消失
    if (cached?.updateAvailable) {
      data.updateAvailable = true;
      data.behindBy = cached.behindBy || 0;
      data.latestSha = cached.latestSha || '';
      data.latestVersion = cached.latestVersion || '';
      data.localSha = local.sha;
    }
    writeUpdateCache(data);
    return data;
  }
  data.latestSha = String(commit.sha || '').slice(0, 7);
  data.latestVersion = await readPackageVersion(repo, branch);
  if (!data.latestVersion) data.latestVersion = await readVersionViaCdn(repo, branch);
  // 拿不到远端版本号时不要静默当成「已最新」——记下原因，面板/诊断会显示
  if (!data.latestVersion) data.error = '无法读取远端版本（contents / raw / jsDelivr 都不可达）';
  if (!local.sha) {
    // GitHub 安装（pnpm 拷贝的文件，没有 .git）：只能按版本号判断
    data.updateAvailable = Boolean(data.latestVersion) && compareSemver(data.latestVersion, local.version) > 0;
    writeUpdateCache(data);
    return data;
  }
  if (commit.sha === local.sha) {
    data.updateAvailable = local.version !== data.latestVersion && Boolean(data.latestVersion)
      ? compareSemver(data.latestVersion, local.version) > 0
      : false;
  } else {
    // 本地 git 已包含该提交（刚合并完 main 时 GitHub compare 可能仍返回旧结果）
    let contains = false;
    try {
      execFileSync('git', ['merge-base', '--is-ancestor', commit.sha, 'HEAD'], { cwd: PLUGIN_ROOT, stdio: 'ignore' });
      contains = true;
    } catch { contains = false; }
    if (contains) {
      data.updateAvailable = compareSemver(data.latestVersion, local.version) > 0;
      writeUpdateCache(data);
      return data;
    }
    const cmp = await githubJson(`https://api.github.com/repos/${repo}/compare/${encodeURIComponent(local.sha)}...${String(commit.sha).slice(0, 7)}`);
    if (cmp && cmp.status) {
      data.behindBy = Number(cmp.behind_by || 0);
      data.aheadBy = Number(cmp.ahead_by || 0);
      data.updateAvailable = data.behindBy > 0;
    } else {
      // compare 失败（本地提交未推送等）→ 用版本号兜底
      data.updateAvailable = compareSemver(data.latestVersion, local.version) > 0;
    }
  }
  writeUpdateCache(data);
  return data;
}

async function readPackageVersion(repo, branch) {
  // 优先用 GitHub contents API（api.github.com 可达；raw.githubusercontent 在部分网络不可达）
  try {
    const res = await githubJson(`https://api.github.com/repos/${repo}/contents/package.json?ref=${encodeURIComponent(branch)}`);
    if (res && res.content) {
      const text = Buffer.from(String(res.content).replace(/\n/g, ''), 'base64').toString('utf8');
      const json = JSON.parse(text);
      if (json.version) return String(json.version);
    }
  } catch { /* ignore */ }
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${repo}/${branch}/package.json`, { headers: githubHeaders() });
    if (!res.ok) return '';
    const json = await res.json();
    return String(json.version || '');
  } catch {
    return '';
  }
}

export function compareSemver(a, b) {
  const pa = String(a || '').split('.').map((x) => Number(x) || 0);
  const pb = String(b || '').split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

/**
 * 给 systemPrompt 用的提示文案（同步读缓存，不阻塞）。
 * 有更新时返回一行；没有则返回空串。
 */
export function updateNoticeText() {
  const cached = readUpdateCache();
  if (!cached || !cached.updateAvailable) return '';
  const url = 'https://github.com/' + (cached.repo || 'myreelsai/myreels-studio');
  if (!cached.localSha) {
    // GitHub 安装（非 git）：按版本号提示
    return '[MyReels Studio] 插件有新版本：当前已加载 v' + cached.localVersion + '，' + cached.branch + ' 最新 v' + cached.latestVersion + '。请提示用户说「帮我升级一下 myreels studio 插件」并调用 myreels_upgrade 自动升级热重载（无需退出 DSH）；也可提示用户在 DSH 插件管理里更新/重装插件（GitHub: ' + url + '）。';
  }
  const local = ((cached.localBranch || '本地') + ' ' + (cached.localSha || '')).trim();
  // jsDelivr 兜底路径没有 commit sha，只说版本，不要输出 "已到  v0.1.27 / 落后 ? 个提交"
  const remote = cached.latestSha
    ? `${cached.branch} 已到 ${cached.latestSha} v${cached.latestVersion}`
    : `${cached.branch} 最新 v${cached.latestVersion}`;
  const behind = Number(cached.behindBy) > 0 ? `，落后 ${cached.behindBy} 个提交` : '';
  return '[MyReels Studio] 插件有新版本：当前已加载 ' + local + ' v' + cached.localVersion + '，' + remote + behind + '。请提示用户说「帮我升级一下 myreels studio 插件」并调用 myreels_upgrade（自动 git pull + DSH 热重载，无需退出 DSH）；也可手动 git pull 后重启 DSH（GitHub: ' + url + '）。';
}
