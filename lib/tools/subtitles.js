import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { configOf } from '../config.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, writeRunState } from '../core/state.js';
import { layoutOfState } from '../storage/layout.js';
import { probeVideoDurationSec } from '../media/ffmpeg.js';
import { buildSrt } from '../story/subtitle.js';
import { analyzeSubtitleFit, applySubtitlePlan, localShotFiles, resolveRenderProfile } from '../episode/finish.js';
import { refreshLocalShots } from '../episode/local-shots.js';
import { resolveEpisodeId } from '../story/client.js';

/**
 * 字幕断句工具：
 *   不带 planJson → 只回报事实（每条字数、预计行数、是否超出屏幕容量、语速），并写一份 plan 骨架
 *   带 planJson   → 应用 Agent 给出的断句方案，写出 SRT
 * 代码不做语义切分；是否切、怎么切由 Agent 决定，代码只校验硬约束（行数上限）。
 */
export default function createTool(config) {
  const cfg = configOf(config);
  return defineTool({
    name: 'myreels_subtitles',
    description: '字幕断句：默认只回报事实（每条字幕字数/预计行数/是否超出屏幕容量/语速）并给出 plan 骨架；传 planJson 时应用 Agent 决定的断句方案并写 SRT。代码不做语义切分。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      planJson: { type: 'string', description: 'Agent 给出的断句方案 JSON（可空；空=只分析）' },
      maxLines: { type: 'number', description: '屏幕最多显示几行（默认 2，硬约束）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          mode: { type: 'string' },
          fitText: { type: 'string' },
          total: { type: 'number' },
          overLimit: { type: 'number' },
          items: { type: 'array', items: { type: 'string' } },
          planPath: { type: 'string' },
          srtPath: { type: 'string' },
          applied: { type: 'number' },
          problems: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        if (!value.ok) return [{ type: 'text', text: [`subtitles ${value.runId}: 未完成`, ...(value.blockers || []).map((b) => `  · ${b}`)].join('\n') }];
        if (value.mode === 'apply') {
          const lines = [
            `subtitles ${value.runId}: 已应用 ${value.applied} 处断句`,
            `- SRT: ${value.srtPath}`,
          ];
          for (const p of value.problems || []) lines.push(`  ! ${p}`);
          for (const w of value.warnings || []) lines.push(`  ! ${w}`);
          return [{ type: 'text', text: lines.join('\n') }];
        }
        const lines = [
          `subtitles ${value.runId}: ${value.total} 条，超出屏幕容量的有 ${value.overLimit} 条`,
          `- 屏幕容量: ${value.fitText}`,
          `- plan 骨架: ${value.planPath}`,
        ];
        for (const line of (value.items || []).slice(0, 12)) lines.push(`  ${line}`);
        for (const w of value.warnings || []) lines.push(`  ! ${w}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const runId = String(args?.runId || '');
      const state = readRunState(runId);
      const blockers = [];
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      const layout = state ? layoutOfState(state) : null;
      if (!layout) blockers.push('无法定位该集产物目录');
      const files = layout ? localShotFiles(layout.shotsDir) : [];
      if (layout && !files.length) blockers.push(`本地没有分镜素材：${layout.shotsDir}`);
      const token = await loginToken(cfg.apiBaseUrl, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
      if (blockers.length) return { ok: false, runId, mode: 'analyze', blockers };

      const res = await httpJsonPaged(`${cfg.apiBaseUrl}/api/v1/story-episodes/${await resolveEpisodeId(cfg.apiBaseUrl, token, state)}/shots`, { token });
      const items = (res.json?.data?.items || []).slice().sort((a, b) => a.shotNo - b.shotNo);
      if (!items.length) return { ok: false, runId, mode: 'analyze', blockers: [`读取分镜失败（HTTP ${res.status}）`] };
      // 断句要按最新视频的时长算：某镜重做后先把本地旧视频换掉。
      const { warnings } = await refreshLocalShots({ base: cfg.apiBaseUrl, token, shotsDir: layout.shotsDir, shots: items });
      const shots = items.map((shot, i) => {
        const name = `shot-${String(shot.shotNo).padStart(2, '0')}.mp4`;
        const file = files.find((f) => f.endsWith(`\\${name}`) || f.endsWith(`/${name}`)) || '';
        return {
          shotNo: shot.shotNo,
          file,
          durationSec: file ? Number(probeVideoDurationSec(file)) || 0 : 0,
          prompt: shot.prompt || '',
          scriptExcerpt: shot.scriptExcerpt || '',
        };
      });

      const profile = resolveRenderProfile({ aspect: state.settings?.aspect || '9:16', cfg });
      const maxLines = Number(args?.maxLines) || profile.maxLines;
      const fitOpts = { fontSize: profile.fontSize, wrap: profile.wrap, maxLines, alignMode: 'asr', asrCacheDir: join(layout.episodeDir, '.asr'), asrModel: cfg.render.asrModel || 'auto' };
      const analysis = analyzeSubtitleFit(shots, fitOpts);
      const planPath = join(layout.episodeDir, `${layout.epName}.subtitle-plan.json`);
      const srtPath = join(layout.episodeDir, 'edit-package', `${layout.epName}.srt`);

      const planJson = String(args?.planJson || '').trim();
      if (!planJson) {
        // 重跑分析就算重新确认过断句方案：刷新修改时间，出片时的“方案可能过期”提示随之消失。
        if (existsSync(planPath)) { try { const now = new Date(); utimesSync(planPath, now, now); } catch { /* ignore */ } }
        const skeleton = {
          note: '把 overLimit 的句子按语义断成 parts；时间不填则按字数比例自动分配',
          maxLines,
          wrap: analysis.fit.wrap,
          splits: analysis.overLimit.map((i) => ({ shotNo: i.shotNo, index: i.index, parts: [i.text], times: [] })),
        };
        // 已有 Agent 方案时不能覆盖；只在没有方案时落骨架
        if (!existsSync(planPath)) writeFileSync(planPath, JSON.stringify(skeleton, null, 2), 'utf8');
        return {
          ok: true,
          runId,
          mode: 'analyze',
          fitText: `每行 ${analysis.fit.wrap} 字 × ${analysis.fit.maxLines} 行 = 最多 ${analysis.fit.maxChars} 字`,
          total: analysis.items.length,
          overLimit: analysis.overLimit.length,
          items: analysis.items.map((i) => `镜${i.shotNo}#${i.index + 1} ${i.chars}字/${i.lines}行 ${i.charsPerSec}字/秒${i.overLimit ? ' ←超限' : ''}`),
          planPath,
          warnings,
        };
      }

      let plan;
      const planIsFile = existsSync(planJson);
      try {
        plan = JSON.parse(planIsFile ? readFileSync(planJson, 'utf8') : planJson);
      } catch (error) {
        return { ok: false, runId, mode: 'apply', blockers: [`planJson 解析失败：${String(error?.message || error)}`] };
      }
      const applied = applySubtitlePlan(shots, plan, fitOpts);
      mkdirSync(dirname(srtPath), { recursive: true });
      writeFileSync(srtPath, buildSrt(applied.cues), 'utf8');
      // 只有用的就是本集那份 plan 文件，才算“已确认”（出片读的是 planPath，传别的方案不能清掉过期提示）。
      if (planIsFile && resolve(planJson) === resolve(planPath) && existsSync(planPath)) {
        try { const now = new Date(); utimesSync(planPath, now, now); } catch { /* ignore */ }
      }
      writeRunState(runId, { ...readRunState(runId), subtitlePath: srtPath, subtitleAt: new Date().toISOString(), subtitlePlan: planPath });
      return {
        ok: true,
        runId,
        mode: 'apply',
        fitText: `每行 ${analysis.fit.wrap} 字 × ${analysis.fit.maxLines} 行 = 最多 ${analysis.fit.maxChars} 字`,
        total: applied.cues.length,
        overLimit: applied.problems.length,
        applied: applied.applied.length,
        srtPath,
        planPath,
        problems: applied.problems,
        warnings,
      };
    },
  });
}
