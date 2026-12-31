/**
 * 让本地分镜跟上平台最新视频。
 *
 * 出片只读本地 shots/shot-XX.mp4。某镜重做后平台换了视频，本地却还是旧文件，成片就会一直用旧画面。
 * 所以下载时把来源（平台视频 + 文件大小）记进 shots/.sources.json，出片前逐镜比对：
 * - 来源没变：直接用本地文件，不产生流量；
 * - 平台换了新视频、本地文件没被动过：只重下这一镜，旧文件归档到 shots/history/；
 * - 没有记录或大小变了（手动替换、分段拼接、旧版下载的）：和平台一样大就补记来源，不一样只提示，绝不覆盖。
 */
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { httpJson } from '../core/http.js';
import { mapConcurrent } from '../core/util.js';
import { fetchMediaToken, signMediaUrl } from '../story/media.js';
import { isTextResponse, writeCacheFile } from '../story/preview-media-cache.js';
import { runFfmpegAsync } from '../media/ffmpeg.js';
import { layoutOfState } from '../storage/layout.js';
import { archiveExisting } from './finish.js';

const sourcesFile = (shotsDir) => join(shotsDir, '.sources.json');

/** 预览页跨集展示分镜：点哪一集就用那一集的 shots 目录，不能用当前预览 run 的集。 */
export function shotsDirForEpisode(state, episodeNo, root = '') {
  const no = Number(episodeNo) || Number(state?.episodeNo) || 0;
  return layoutOfState({ ...(state || {}), episodeNo: no }, root)?.shotsDir || '';
}

/** 平台视频的身份：优先文件 id，没有时用去掉签名参数的地址。 */
const videoKey = (video) => (video?.userFileId ? `file:${video.userFileId}` : video?.url ? `url:${String(video.url).split('?')[0]}` : '');

function readSources(shotsDir) {
  try {
    const parsed = JSON.parse(readFileSync(sourcesFile(shotsDir), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 记下本地分镜文件对应平台上的哪个视频。写失败只影响下次判断。 */
export function recordShotSource(file, video) {
  const key = videoKey(video);
  if (!key) return;
  try {
    const sources = readSources(dirname(file));
    sources[basename(file)] = { key, size: statSync(file).size };
    writeCacheFile(sourcesFile(dirname(file)), JSON.stringify(sources, null, 2));
  } catch { /* ignore */ }
}

async function videoUrl(base, token, video) {
  if (video.userFileId) {
    const res = await httpJson(`${base}/api/v1/user-files/download/${video.userFileId}`, { token });
    if (typeof res.json?.data === 'string' && res.json.data) return res.json.data;
  }
  return video.url ? signMediaUrl(video.url, await fetchMediaToken(base, token), base) : '';
}

async function remoteSize(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
    return res.ok ? Number(res.headers.get('content-length') || 0) : 0;
  } catch {
    return 0;
  }
}

/** 平台明确回复文件不存在（区别于网络问题）。 */
async function isGone(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15000) });
    return res.status === 404 || res.status === 410;
  } catch {
    return false;
  }
}

/** 下载视频：带超时，CDN 卡住时不会让出片一直等下去。 */
async function downloadVideo(url, timeoutMs) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length ? buf : null;
  } catch {
    return null;
  }
}

/**
 * 状态 200 的响应也要确认能完整解码，避免截断/损坏的响应把好好的旧分镜换掉。
 * 只听 ffprobe 的时长不够：faststart 视频的头部完整、正文被截掉时它仍报告原时长。
 */
async function isPlayableVideo(data) {
  const tmp = join(tmpdir(), `myreels-shot-check-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`);
  try {
    writeFileSync(tmp, data);
    try {
      await runFfmpegAsync(['-v', 'error', '-xerror', '-nostdin', '-i', tmp, '-f', 'null', '-'], 120000);
      return true;
    } catch (error) {
      // 本机没装 ffmpeg：无法校验，按原行为放行（出片本身也依赖 ffmpeg）。
      return error?.code === 'ENOENT';
    }
  } catch {
    return false;
  } finally {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

/** 用新视频换掉本地旧文件：旧文件先归档；写入失败（如被剪映占用）就恢复原样。 */
function replaceShotFile(file, data) {
  let archived = '';
  try {
    archived = archiveExisting(file, dirname(file), basename(file, '.mp4'));
    if (writeCacheFile(file, data)) return true;
  } catch { /* 归档失败时原文件没动 */ }
  try { if (archived && !existsSync(file)) renameSync(archived, file); } catch { /* 恢复不了时旧文件仍在 history/ */ }
  return false;
}

// 同一镜的检查/替换只跑一份：同时开 render 与 finish 时不会各下一遍、各归档一遍。
const inflight = new Map();

async function syncOne({ base, token, shotsDir, no, video, stem, downloadTimeoutMs }) {
  const file = `${stem}.mp4`;
  let size = 0;
  try {
    size = statSync(file).size;
  } catch {
    return { no, refreshed: false, warning: '' }; // 排队期间文件被移走：按缺镜交给原来的逻辑
  }
  const source = readSources(shotsDir)[basename(file)];
  const untouched = source?.size === size;
  if (untouched && source.key === videoKey(video)) return { no, refreshed: false, warning: '' };
  const url = await videoUrl(base, token, video);
  if (untouched) {
    const data = url ? await downloadVideo(url, downloadTimeoutMs) : null;
    if (data?.length && !isTextResponse(data) && await isPlayableVideo(data) && replaceShotFile(file, data)) {
      recordShotSource(file, video);
      return { no, refreshed: true, warning: `镜 ${no} 重做过：本地已换成平台最新视频，旧视频在 shots/history/` };
    }
    return { no, refreshed: false, warning: `镜 ${no} 重做过，但新视频下载或写入失败，本次仍是本地旧视频；请检查网络，或关闭正在使用该文件的程序后重试` };
  }
  const remote = url ? await remoteSize(url) : 0;
  if (remote === size) {
    recordShotSource(file, video);
    return { no, refreshed: false, warning: '' };
  }
  return {
    no,
    refreshed: false,
    warning: remote
      ? `镜 ${no} 的本地文件不是平台最新视频（可能手动替换过，也可能是重做前的旧视频），没有自动替换；要改用平台最新视频，请先移走 ${file}，再运行 myreels_render`
      : '',
  };
}

/**
 * 出片/断句前调用：把重做过的分镜换成平台最新视频。
 * 只处理本地已有的 shot-XX.mp4；缺失的分镜和分段目录（shot-XX/）仍由各工具按原逻辑处理。
 * 返回 { refreshed: 已更新的镜号, warnings: 需要告诉用户的提示 }。
 */
export async function refreshLocalShots({ base, token, shotsDir, shots, downloadTimeoutMs = 120000 }) {
  const seen = new Set();
  const targets = [];
  for (const shot of shotsDir && Array.isArray(shots) ? shots : []) {
    const no = Number(shot?.shotNo);
    const video = shot?.outputs?.latestVideo;
    if (!(no > 0) || seen.has(no) || video?.status !== 'completed' || !videoKey(video)) continue;
    seen.add(no); // 平台翻页期间列表变化可能返回重复的同一镜：只处理一次
    const stem = join(shotsDir, `shot-${String(no).padStart(2, '0')}`);
    if (existsSync(`${stem}.mp4`) && !existsSync(stem)) targets.push({ no, video, stem });
  }
  const results = await mapConcurrent(targets, 4, async ({ no, video, stem }) => {
    const file = `${stem}.mp4`;
    if (!inflight.has(file)) {
      inflight.set(file, syncOne({ base, token, shotsDir, no, video, stem, downloadTimeoutMs }).finally(() => inflight.delete(file)));
    }
    try {
      return await inflight.get(file);
    } catch {
      return { no, refreshed: false, warning: `镜 ${no} 重做过，但检查或更新本地视频时出错，本次仍是本地旧视频；请稍后重试` };
    }
  });
  const byNo = (a, b) => a - b;
  const sorted = results.slice().sort((a, b) => byNo(a.no, b.no));
  return { refreshed: sorted.filter((r) => r.refreshed).map((r) => r.no), warnings: sorted.map((r) => r.warning).filter(Boolean) };
}

/** 预览里点“用本地播放器播放”时调用：本地没有这一镜就下载平台最新视频到 shots 目录，再交给系统播放器。 */
export async function ensureShotFile({ base, token, shotsDir, shot }) {
  const no = Number(shot?.shotNo);
  const video = shot?.outputs?.latestVideo;
  if (!(no > 0) || !video || video.status !== 'completed' || !videoKey(video)) return { file: '', error: '该分镜还没有完成的视频' };
  const tag = String(no).padStart(2, '0');
  // 该镜用了分段（shots/shot-XX/）时不能写 shot-XX.mp4：那会改变 finish/subtitles 的出片输入。
  // 预览播放只下载到 .shot-preview-XX.mp4（localShotFiles 不会匹配它）。
  const segmented = existsSync(join(shotsDir, `shot-${tag}`));
  const file = join(shotsDir, segmented ? `.shot-preview-${tag}.mp4` : `shot-${tag}.mp4`);
  if (!segmented && existsSync(file)) {
    try { await refreshLocalShots({ base, token, shotsDir, shots: [shot] }); } catch { /* 用本地已有的 */ }
    return { file, error: '' };
  }
  // 分段镜的预览文件没过期就直接用：不重复下载，播放器正开着它时也能再点。
  if (segmented && existsSync(file)) {
    const source = readSources(shotsDir)[basename(file)];
    if (source?.key === videoKey(video) && source.size === statSync(file).size) return { file, error: '' };
  }
  const url = await videoUrl(base, token, video);
  const data = url ? await downloadVideo(url, 120000) : null;
  if (!data?.length || isTextResponse(data) || !(await isPlayableVideo(data))) {
    return { file: '', error: !url || await isGone(url) ? '平台上的视频文件已不存在，本机也没有这一镜的文件；需要重新生成该分镜' : '下载分镜视频失败，请稍后重试' };
  }
  if (!writeCacheFile(file, data)) return { file: '', error: '保存分镜视频失败' };
  recordShotSource(file, video);
  return { file, error: '' };
}
