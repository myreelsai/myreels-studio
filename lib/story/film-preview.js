import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { runFfmpeg, runFfmpegAsync } from '../media/ffmpeg.js';

/**
 * 成片 480p 预览视频的持久缓存：
 * 放在成片同目录的 .preview-cache/ 下，和预览 HTML 的输出目录解耦。
 * 文件名带上源成片 size + mtime 指纹，成片被覆盖后自动换新缓存。
 */
export function filmPreviewCachePath(finalPath, statInfo = null) {
  const info = statInfo || statSync(finalPath);
  const name = basename(finalPath);
  const stem = name.replace(/\.(mp4|webm)$/i, '');
  const mtimeMs = Number(
    info.mtimeMs ?? (info.mtime instanceof Date ? info.mtime.getTime() : info.mtime) ?? info.mtime ?? 0,
  );
  return join(dirname(finalPath), '.preview-cache', `${stem}.preview-v1-${Number(info.size) || 0}-${Math.round(mtimeMs)}.mp4`);
}

export function filmPreviewFfmpegArgs(input, output) {
  return [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-i', input,
    '-vf', "scale='min(480,iw)':-2",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30',
    '-c:a', 'aac', '-b:a', '64k', '-movflags', '+faststart',
    output,
  ];
}

function isUsableFile(file) {
  try {
    return existsSync(file) && statSync(file).size > 0;
  } catch {
    return false;
  }
}

function pruneOldPreviews(cacheDir, stem, keepName) {
  try {
    for (const name of readdirSync(cacheDir)) {
      if (name !== keepName && name.startsWith(`${stem}.preview-v1-`) && name.endsWith('.mp4')) {
        rmSync(join(cacheDir, name), { force: true });
      }
    }
  } catch {
    /* 旧缓存清理失败不影响当前预览 */
  }
}

function commitPreview(tmp, cachePath, cacheDir, stem) {
  if (!isUsableFile(tmp)) {
    rmSync(tmp, { force: true });
    throw new Error('ffmpeg 未产出成片预览视频');
  }
  rmSync(cachePath, { force: true });
  renameSync(tmp, cachePath);
  pruneOldPreviews(cacheDir, stem, basename(cachePath));
}

export function ensureFilmPreviewSync(finalPath, { force = false } = {}) {
  const cachePath = filmPreviewCachePath(finalPath);
  if (!force && isUsableFile(cachePath)) return cachePath;
  const cacheDir = dirname(cachePath);
  mkdirSync(cacheDir, { recursive: true });
  const stem = basename(finalPath).replace(/\.(mp4|webm)$/i, '');
  const tmp = `${cachePath}.tmp-${process.pid}-${Date.now()}.mp4`;
  try {
    runFfmpeg(filmPreviewFfmpegArgs(finalPath, tmp), 300000);
    commitPreview(tmp, cachePath, cacheDir, stem);
    return cachePath;
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export async function ensureFilmPreviewAsync(finalPath, { force = false } = {}) {
  const cachePath = filmPreviewCachePath(finalPath);
  if (!force && isUsableFile(cachePath)) return cachePath;
  const cacheDir = dirname(cachePath);
  mkdirSync(cacheDir, { recursive: true });
  const stem = basename(finalPath).replace(/\.(mp4|webm)$/i, '');
  const tmp = `${cachePath}.tmp-${process.pid}-${Date.now()}.mp4`;
  try {
    await runFfmpegAsync(filmPreviewFfmpegArgs(finalPath, tmp), 300000);
    commitPreview(tmp, cachePath, cacheDir, stem);
    return cachePath;
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}
