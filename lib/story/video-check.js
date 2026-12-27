/**
 * 分镜视频抽帧检查的文件/抽帧逻辑（默认不自动执行，只有用户明确要求时由工具触发）。
 * 每个分镜产出：若干单帧 JPG + 一张横向联系表 JPG，供 Harness 用视觉工具查看。
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { probeVideoDurationSec, runFfmpeg } from '../media/ffmpeg.js';

export const VIDEO_CHECK_DEFAULT_FRAMES = 3;
export const VIDEO_CHECK_MAX_FRAMES = 8;

/** 每镜最多抽 1..8 帧，非数字/0 用默认 3。 */
export function normalizeFrameCount(value) {
  const fallback = VIDEO_CHECK_DEFAULT_FRAMES;
  const count = Math.floor(Number(value) || fallback);
  return Math.max(1, Math.min(VIDEO_CHECK_MAX_FRAMES, count));
}

/**
 * 在视频时长内等间隔取帧时刻（每段中点，避开首尾黑场/关键帧边界）。
 * 时长未知或无效时只取 0s 首帧；极短视频去重后可能少于请求帧数。
 */
export function buildFrameSampleTimes(durationSec, framesPerShot = VIDEO_CHECK_DEFAULT_FRAMES) {
  const count = normalizeFrameCount(framesPerShot);
  const duration = Number(durationSec);
  if (!Number.isFinite(duration) || duration <= 0) return [0];
  const safeEnd = Math.max(0, duration - 0.1);
  const times = [];
  for (let index = 0; index < count; index += 1) {
    const fraction = (index + 0.5) / count;
    const raw = Math.min(safeEnd, Math.max(0, fraction * duration));
    const rounded = Math.round(raw * 100) / 100;
    if (!times.includes(rounded)) times.push(rounded);
  }
  return times.length ? times : [0];
}

export function frameCheckFilePlan(shotNo) {
  const tag = String(Math.max(1, Math.floor(Number(shotNo) || 1))).padStart(2, '0');
  return {
    tag,
    sheetName: `shot-${tag}-sheet.jpg`,
    frameName: (index) => `shot-${tag}-frame-${String(index + 1).padStart(2, '0')}.jpg`,
  };
}

/**
 * 从本地视频抽帧并生成联系表。
 * runFfmpegImpl / probeDurationImpl 可注入，便于单测不依赖真实 ffmpeg。
 */
export function extractVideoFrames({
  videoPath,
  outDir,
  shotNo,
  framesPerShot = VIDEO_CHECK_DEFAULT_FRAMES,
  durationSec = 0,
  runFfmpegImpl = runFfmpeg,
  probeDurationImpl = probeVideoDurationSec,
} = {}) {
  mkdirSync(outDir, { recursive: true });
  let duration = 0;
  try { duration = Number(probeDurationImpl(videoPath)); } catch { duration = 0; }
  if (!Number.isFinite(duration) || duration <= 0) duration = Number(durationSec) || 0;
  const count = normalizeFrameCount(framesPerShot);
  const times = buildFrameSampleTimes(duration, count);
  const plan = frameCheckFilePlan(shotNo);
  const frames = [];
  for (let index = 0; index < times.length; index += 1) {
    const framePath = join(outDir, plan.frameName(index));
    runFfmpegImpl([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-ss', String(times[index]),
      '-i', videoPath,
      '-frames:v', '1',
      '-vf', 'scale=480:-2',
      '-q:v', '3',
      framePath,
    ], 60000);
    frames.push({ index: index + 1, timeSec: times[index], path: framePath });
  }
  const sheetPath = join(outDir, plan.sheetName);
  if (frames.length === 1) {
    copyFileSync(frames[0].path, sheetPath);
  } else {
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];
    for (const frame of frames) args.push('-i', frame.path);
    args.push(
      '-filter_complex', `${frames.map((_, index) => `[${index}:v]`).join('')}hstack=inputs=${frames.length}`,
      '-frames:v', '1',
      '-q:v', '3',
      sheetPath,
    );
    runFfmpegImpl(args, 60000);
  }
  return {
    durationSec: Number.isFinite(duration) ? Math.round(duration * 100) / 100 : 0,
    frames,
    sheetPath,
  };
}
