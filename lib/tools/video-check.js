import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { fetchBinary, httpJson, httpJsonPaged } from '../core/http.js';
import { readRunState } from '../core/state.js';
import { layoutOfState, runsRoot } from '../storage/layout.js';
import { resolveEpisodeId } from '../story/client.js';
import { fetchMediaToken, signMediaUrl } from '../story/media.js';
import {
  VIDEO_CHECK_DEFAULT_FRAMES,
  VIDEO_CHECK_MAX_FRAMES,
  extractVideoFrames,
  normalizeFrameCount,
} from '../story/video-check.js';

function localStamp(date = new Date()) {
  const p = (value, n = 2) => String(value).padStart(n, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}-${p(date.getMilliseconds(), 3)}`;
}

async function resolveLatestVideoUrl(base, token, latest, mediaState) {
  const fileId = String(latest?.userFileId || '').trim();
  let raw = '';
  if (fileId) {
    const dl = await httpJson(`${base}/api/v1/user-files/download/${encodeURIComponent(fileId)}`, { token }).catch(() => null);
    const data = dl?.json?.data;
    raw = typeof data === 'string' ? data : String(data?.url || data?.downloadUrl || '');
  }
  if (!raw && latest?.url) raw = String(latest.url);
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (mediaState.token === undefined) mediaState.token = await fetchMediaToken(base, token);
  return signMediaUrl(raw, mediaState.token || '', base);
}

export default function createTool(config) {
  return defineTool({
    name: 'myreels_video_check',
    description:
      '分镜视频抽帧检查（默认关闭；仅当用户明确要求「出视频后抽帧检查/验收视频」时才调用，不得在普通生成流程中自动执行）：从指定分镜的最新已完成视频里等间隔抽帧，生成每镜单帧 JPG 和一张横向联系表 JPG，返回本地绝对路径供 Harness 用视觉工具查看并回报问题。只读检查，不重抽、不抽卡、不修改提示词、不扣生成点数。',
    parameters: {
      runId: { type: 'string', description: 'runId（run_start / project_open 返回的 runId）' },
      shotNos: { type: 'array', items: { type: 'number' }, description: '只抽查指定分镜号（可空=全部已有完成视频的分镜）' },
      framesPerShot: { type: 'number', description: `每个分镜抽几帧（默认 ${VIDEO_CHECK_DEFAULT_FRAMES}，范围 1-${VIDEO_CHECK_MAX_FRAMES}）` },
      outDir: { type: 'string', description: '抽帧输出目录（可空=默认写到 <产物根>/<剧名>/素材/epNN/frame-check/<时间戳>/）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          episodeNo: { type: 'number' },
          outDir: { type: 'string' },
          framesPerShot: { type: 'number' },
          checked: { type: 'number' },
          totalFrames: { type: 'number' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                shotNo: { type: 'number' },
                shotId: { type: 'string' },
                title: { type: 'string' },
                durationSec: { type: 'number' },
                videoSource: { type: 'string' },
                sheetPath: { type: 'string' },
                frames: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      index: { type: 'number' },
                      timeSec: { type: 'number' },
                      path: { type: 'string' },
                    },
                  },
                },
                error: { type: 'string' },
              },
            },
          },
          skipped: { type: 'array', items: { type: 'string' } },
          failed: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, value) {
        const lines = [`视频抽帧检查：${value.ok ? 'OK' : '未完成'}（仅手动触发；不自动重抽）`];
        if (value.outDir) lines.push(`- 输出目录：${value.outDir}`);
        lines.push(`- 已检查：${value.checked || 0} 个分镜 / ${value.totalFrames || 0} 帧（每镜最多 ${value.framesPerShot || VIDEO_CHECK_DEFAULT_FRAMES} 帧）`);
        for (const item of value.results || []) {
          if (!item.sheetPath) {
            if (item.error) lines.push(`- 分镜 ${item.shotNo}：抽帧失败 — ${item.error}`);
            continue;
          }
          lines.push(`- 分镜 ${item.shotNo}${item.title ? `「${item.title}」` : ''}（${item.durationSec}s，${item.videoSource === 'local' ? '本地视频' : '最新远程视频'}）`);
          lines.push(`  联系表：${item.sheetPath}`);
          for (const frame of item.frames || []) lines.push(`  · 第 ${frame.index} 帧 @ ${frame.timeSec}s：${frame.path}`);
        }
        for (const item of value.skipped || []) lines.push(`  · 跳过：${item}`);
        for (const item of value.failed || []) lines.push(`  ! 失败：${item}`);
        for (const item of value.warnings || []) lines.push(`  · 提示：${item}`);
        for (const item of value.blockers || []) lines.push(`  · 阻断：${item}`);
        if (value.ok) {
          lines.push('- 下一步：用 read_image 逐张查看联系表（或需要细节时看单帧）并回报画面问题；本工具不会自动重抽，是否处理由用户决定。');
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const runId = String(args?.runId || '');
      const blockers = [];
      const skipped = [];
      const failed = [];
      const warnings = [];
      const results = [];
      const framesPerShot = normalizeFrameCount(args?.framesPerShot ?? VIDEO_CHECK_DEFAULT_FRAMES);
      const state = readRunState(runId);
      if (!state) blockers.push(`找不到 run state：${runId || '(空)'}`);
      const token = await loginToken(base, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
      const layout = layoutOfState(state);
      const outDir = String(args?.outDir || '').trim()
        ? resolve(String(args.outDir).trim())
        : join(layout?.episodeDir || join(runsRoot(), 'frame-check'), 'frame-check', localStamp());
      const baseResult = {
        ok: false,
        runId,
        episodeNo: Number(state?.episodeNo) || 0,
        outDir,
        framesPerShot,
        checked: 0,
        totalFrames: 0,
        results,
        skipped,
        failed,
        warnings,
        blockers,
      };
      if (state && token && !blockers.length) {
        const episodeKey = await resolveEpisodeId(base, token, state);
        const shotsRes = await httpJsonPaged(`${base}/api/v1/story-episodes/${episodeKey}/shots`, { token });
        if (shotsRes.status !== 200) {
          blockers.push(`读取分镜列表失败（HTTP ${shotsRes.status}）`);
        } else {
          const allShots = (shotsRes.json?.data?.items || [])
            .map((shot, index) => ({ ...shot, shotNo: Number(shot.shotNo) > 0 ? Number(shot.shotNo) : index + 1 }))
            .sort((a, b) => a.shotNo - b.shotNo);
          const requested = Array.isArray(args?.shotNos)
            ? [...new Set(args.shotNos.map(Number).filter((n) => Number.isFinite(n) && n > 0))]
            : [];
          const byNo = new Map(allShots.map((shot) => [shot.shotNo, shot]));
          for (const no of requested) if (!byNo.has(no)) skipped.push(`分镜 ${no}：当前集不存在该分镜`);
          const selected = requested.length ? requested.filter((no) => byNo.has(no)).map((no) => byNo.get(no)) : allShots;
          mkdirSync(outDir, { recursive: true });
          const mediaState = {};
          let tempDir = '';
          try {
            for (const shot of selected) {
              const shotNo = shot.shotNo;
              const latest = shot.outputs?.latestVideo;
              if (!latest) {
                skipped.push(`分镜 ${shotNo}：暂无最新视频记录`);
                continue;
              }
              if (latest.status !== 'completed') {
                skipped.push(`分镜 ${shotNo}：最新视频未完成（status=${latest.status || '未知'}）`);
                continue;
              }
              if (!latest.url && !latest.userFileId) {
                skipped.push(`分镜 ${shotNo}：最新视频缺少可下载地址（url/userFileId 都为空）`);
                continue;
              }
              let videoPath = '';
              let videoSource = 'remote';
              const url = await resolveLatestVideoUrl(base, token, latest, mediaState).catch(() => '');
              if (url) {
                const buf = await fetchBinary(url).catch(() => null);
                if (buf && buf.length) {
                  if (!tempDir) tempDir = mkdtempSync(join(tmpdir(), 'myreels-video-check-'));
                  videoPath = join(tempDir, `shot-${String(shotNo).padStart(2, '0')}.mp4`);
                  writeFileSync(videoPath, buf);
                }
              }
              if (!videoPath && layout?.shotsDir) {
                const local = join(layout.shotsDir, `shot-${String(shotNo).padStart(2, '0')}.mp4`);
                if (existsSync(local) && statSync(local).size > 0) {
                  videoPath = local;
                  videoSource = 'local';
                  warnings.push(`分镜 ${shotNo}：最新远程视频下载失败，回退使用本地已有素材检查（可能不是最新版本）`);
                }
              }
              if (!videoPath) {
                skipped.push(`分镜 ${shotNo}：无法获取最新视频文件（远程下载失败且本地没有素材）`);
                continue;
              }
              try {
                const extracted = extractVideoFrames({
                  videoPath,
                  outDir,
                  shotNo,
                  framesPerShot,
                  durationSec: Number(shot.durationSeconds) || 0,
                });
                results.push({
                  shotNo,
                  shotId: String(shot.id || ''),
                  title: String(shot.title || ''),
                  durationSec: extracted.durationSec,
                  videoSource,
                  sheetPath: extracted.sheetPath,
                  frames: extracted.frames,
                  error: '',
                });
              } catch (error) {
                const message = String(error?.message || error).slice(0, 300);
                failed.push(`分镜 ${shotNo}：抽帧失败 — ${message}`);
                results.push({
                  shotNo,
                  shotId: String(shot.id || ''),
                  title: String(shot.title || ''),
                  durationSec: Number(shot.durationSeconds) || 0,
                  videoSource,
                  sheetPath: '',
                  frames: [],
                  error: message,
                });
              }
            }
          } finally {
            if (tempDir) rmSync(tempDir, { recursive: true, force: true });
          }
          if (!results.some((item) => item.frames.length > 0) && !failed.length) {
            blockers.push('没有可抽帧检查的已完成分镜视频（详见 skipped）');
          }
        }
      }
      const checked = results.filter((item) => item.frames.length > 0);
      baseResult.checked = checked.length;
      baseResult.totalFrames = checked.reduce((sum, item) => sum + item.frames.length, 0);
      baseResult.ok = blockers.length === 0 && failed.length === 0 && checked.length > 0;
      return baseResult;
    },
  });
}
