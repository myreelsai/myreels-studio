import { spawn } from 'node:child_process';
import { extname, resolve, sep } from 'node:path';

// 只允许本地播放器打开视频文件；绝不接受可执行文件或任意路径。
export const OPENABLE_MEDIA_EXTENSIONS = ['.mp4', '.webm', '.mov', '.m4v', '.mkv'];

/** 校验 filePath 是指定成片目录内的受支持视频文件；Windows/macOS 路径按大小写不敏感处理。 */
export function isAllowedMediaPath(filePath, allowedDirs, { caseInsensitive = process.platform === 'win32' || process.platform === 'darwin' } = {}) {
  const file = String(filePath || '').trim();
  if (!file) return false;
  if (!OPENABLE_MEDIA_EXTENSIONS.includes(extname(file).toLowerCase())) return false;
  const resolvedFile = resolve(file);
  const normalizedFile = caseInsensitive ? resolvedFile.toLowerCase() : resolvedFile;
  for (const rawDir of allowedDirs || []) {
    const dir = String(rawDir || '').trim();
    if (!dir) continue;
    const resolvedDir = resolve(dir);
    const normalizedDir = caseInsensitive ? resolvedDir.toLowerCase() : resolvedDir;
    const prefix = normalizedDir.endsWith(sep) ? normalizedDir : normalizedDir + sep;
    if (normalizedFile.startsWith(prefix)) return true;
  }
  return false;
}

/** 用系统默认播放器打开本地视频，不阻塞插件请求。可注入 spawnImpl 方便单测。 */
export function openWithSystemPlayer(filePath, { spawnImpl = spawn, platform = process.platform } = {}) {
  const file = String(filePath || '');
  const run = typeof spawnImpl === 'function' ? spawnImpl : spawn;
  let child;
  let label;
  if (platform === 'win32') {
    // 不经过 cmd/shell，避免路径中的 &、^ 等被当成命令分隔符。
    child = run('explorer.exe', [file], { detached: true, stdio: 'ignore', windowsHide: true });
    label = 'Windows 默认播放器';
  } else {
    const command = platform === 'darwin' ? 'open' : 'xdg-open';
    child = run(command, [file], { detached: true, stdio: 'ignore' });
    label = platform === 'darwin' ? 'macOS 默认播放器' : '系统默认播放器';
  }
  try { child?.on?.('error', () => {}); } catch { /* ignore */ }
  try { child?.unref?.(); } catch { /* ignore */ }
  return label;
}
