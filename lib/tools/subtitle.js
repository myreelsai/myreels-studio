import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolveEpisodeId } from '../story/client.js';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, fetchBinary, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, writeRunState } from '../core/state.js';
import { layoutOfState, runsRoot } from '../storage/layout.js';
import { compactNulls } from '../core/util.js';
import { probeDurationSec } from '../media/ffmpeg.js';
import { parseShotCuesDetailed, scaleCues, buildSrt, auditCues } from '../story/subtitle.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_subtitle',
    description: '按分镜脚本时间段生成字幕 SRT（用视频实际时长缩放），不调用外部 ASR；可交给 myreels_render 的 subtitles 参数烧录。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      outPath: { type: 'string', description: '输出 srt 路径（可空，默认 <产物根>/<剧名>/epNN/epNN.srt）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          path: { type: 'string' },
          shots: { type: 'number' },
          cues: { type: 'number' },
          formats: { type: 'object' },
          warnings: { type: 'array', items: { type: 'string' } },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [`subtitle ${value.runId}: ${value.cues} 条 / ${value.shots} 镜`];
        if (value.path) lines.push(`- 文件: ${value.path}`);
        const formats = value.formats || {};
        const formatText = Object.entries(formats).map(([k, v]) => `${k}=${v}`).join(' ');
        if (formatText) lines.push(`- 解析格式: ${formatText}`);
        for (const w of value.warnings || []) lines.push(`  ! ${w}`);
        for (const b of value.blockers || []) lines.push(`  · ${b}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const creds = credentialsOf(cfg);
      const runId = String(args?.runId || '');
      const blockers = [];
      const state = readRunState(runId);
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      const token = await loginToken(base, creds);
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');

      const dir = mkdtempSync(join(tmpdir(), 'myreels-sub-'));
      const allCues = [];
      const warnings = [];
      const formats = {};
      let shots = 0;
      let itemCount = 0;
      let videoCount = 0;
      let downloaded = 0;
      let lastStatus = '';
      let lastText = '';
      try {
        if (state && token && !blockers.length) {
          const res = await httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token });
          lastStatus = String(res.status);
          lastText = String(res.text || '').slice(0, 120);
          const items = res.json?.data?.items || [];
          itemCount = items.length;
          let offset = 0;
          for (const shot of items) {
            const v = shot.outputs?.latestVideo;
            if (!v || v.status !== 'completed') continue;
            videoCount += 1;
            let url = '';
            if (v.userFileId) {
              const d = await httpJson(`${base}/api/v1/user-files/download/${v.userFileId}`, { token });
              if (typeof d.json?.data === 'string') url = d.json.data;
            }
            if (!url) continue;
            const buf = await fetchBinary(url);
            if (!buf) continue;
            downloaded += 1;
            const file = join(dir, `shot-${shot.shotNo || shots + 1}.mp4`);
            writeFileSync(file, buf);
            const duration = probeDurationSec(file);
            const parsed = parseShotCuesDetailed(shot.prompt || shot.description);
            const raw = parsed.cues;
            formats[parsed.format] = (formats[parsed.format] || 0) + 1;
            const audit = auditCues(raw, {
              shotDurationSec: Number.isFinite(duration) ? duration : 0,
              scriptText: String(shot.scriptExcerpt || ''),
            });
            for (const issue of audit.issues) {
              if (issue.level === 'warn') warnings.push(`镜 ${shot.shotNo || shots + 1}: ${issue.message}`);
            }
            if (audit.unmatched > 0) warnings.push(`镜 ${shot.shotNo || shots + 1}: ${audit.unmatched} 条字幕未在剧本原文中找到`);
            if (!raw.length || !Number.isFinite(duration) || duration <= 0) continue;
            const span = parsed.span > 0 ? parsed.span : Math.max(...raw.map((c) => c.end));
            const scaled = scaleCues(raw, duration, span);
            for (const cue of scaled) {
              allCues.push({ start: cue.start + offset, end: cue.end + offset, text: cue.text });
            }
            offset += duration;
            shots += 1;
          }
        }
        if (!allCues.length) blockers.push(`没有可生成字幕的分镜视频（items=${itemCount}, videos=${videoCount}, downloaded=${downloaded}, http=${lastStatus}）${lastText}`);
        let outPath = String(args?.outPath || '');
        if (!outPath) outPath = layoutOfState(state)?.subtitlePath || join(runsRoot(), '.subtitles', `${runId}.srt`);
        if (allCues.length) {
          mkdirSync(dirname(outPath), { recursive: true });
          writeFileSync(outPath, buildSrt(allCues), 'utf8');
          if (state) writeRunState(runId, { ...state, subtitlePath: outPath, subtitleAt: new Date().toISOString() });
        }
        return compactNulls({ ok: blockers.length === 0, runId, path: outPath, shots, cues: allCues.length, formats, warnings, blockers });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  });
}
