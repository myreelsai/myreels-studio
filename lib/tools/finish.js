import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolveEpisodeId } from '../story/client.js';
import { dirname, join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { rerollReportLines, qualityNoteList, shotRerollRecord } from '../story/shot-reroll.js';
import { configOf } from '../config.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, writeRunState } from '../core/state.js';
import { layoutOfState } from '../storage/layout.js';
import { probeVideoDurationSec } from '../media/ffmpeg.js';
import { buildSrt } from '../story/subtitle.js';
import {
  resolveRenderProfile,
  buildEpisodeCues,
  buildEpisodeCuesAsync,
  applySubtitlePlan,
  applySubtitlePlanAsync,
  buildTimecodeIndex,
  formatClock,
  localShotFiles,
  archiveExisting,
  renderEpisode,
  renderEpisodeAsync,
} from '../episode/finish.js';
import { refreshLocalShots } from '../episode/local-shots.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_finish',
    description: '一集收尾：按本地分镜素材直接出成片（归一化+拼接+烧字幕），并生成检查单 review.md 与修复清单 repair.json；需要剪映精修时同时给出素材包。默认不改正式成片，final=true 才写 epNN.mp4（旧版自动归档到 history/）。默认的“生成→成片”流程不变：用户只说生成/推进/出成片/收尾时，仍用本工具 final=true 直接出正式成片（FFmpeg）。只有用户明确说出剪剧、剪辑、精剪、接入剪映或要求在剪映里做后期时，才默认改走剪剧默认流程由剪映原生导出；此时本工具的 final=true 仅在用户明确要求插件直接出片或接受非剪映成片时用于交付，final=false 仍用于预览/检查单/素材包。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      final: { type: 'boolean', description: '写正式成片 epNN.mp4（默认 false，输出 epNN.preview.mp4）' },
        qualityNotes: { type: 'array', items: { type: 'string' }, description: '已知瑕疵备注（可空，如用户指出或剪映复核发现的问题），会写进 review.md 与 repair.json' },
      subtitle: { type: 'boolean', description: '是否烧录字幕（默认 true）' },
      fontSize: { type: 'number', description: '字幕字号（默认取 config.render.subtitleFontSize）' },
      wrap: { type: 'number', description: '每行字数（默认取 config.render.subtitleWrap）' },
      maxChars: { type: 'number', description: '单条字幕最长字数，超出自动切分成多条依次显示（默认取 config.render.subtitleMaxChars）' },
      marginV: { type: 'number', description: '字幕底部边距（默认取 config.render.subtitleMarginV）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          video: { type: 'string' },
          noSubtitleVideo: { type: 'string' },
          sizeMb: { type: 'number' },
          durationSec: { type: 'number' },
          subtitleBurned: { type: 'boolean' },
          cues: { type: 'number' },
          shots: { type: 'number' },
          missing: { type: 'number' },
          reviewPath: { type: 'string' },
          repairPath: { type: 'string' },
          editPackage: { type: 'string' },
          archived: { type: 'string' },
          archivedNoSubtitle: { type: 'string' },
          formatsText: { type: 'string' },
          warnings: { type: 'array', items: { type: 'string' } },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        if (!value.ok) {
          return [{ type: 'text', text: [`finish ${value.runId}: 未完成`, ...(value.blockers || []).map((b) => `  · ${b}`)].join('\n') }];
        }
        const lines = [
          `finish ${value.runId}: ${value.shots} 镜 / ${value.cues} 条字幕 / ${value.durationSec}s`,
          `- 成片: ${value.video}（${value.sizeMb} MB，字幕${value.subtitleBurned ? '已烧录' : '未烧录'}）`,
          `- 检查单: ${value.reviewPath}`,
          `- 修复清单: ${value.repairPath}`,
          `- 剪映素材包: ${value.editPackage}`,
        ];
        if (value.archived) lines.push(`- 旧成片已归档: ${value.archived}`);
        if (value.noSubtitleVideo) lines.push(`- 无字幕成片: ${value.noSubtitleVideo}`);
        for (const w of value.warnings || []) lines.push(`  ! ${w}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = cfg.apiBaseUrl;
      const runId = String(args?.runId || '');
      const blockers = [];
      const state = readRunState(runId);
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      const layout = state ? layoutOfState(state) : null;
      if (!layout) blockers.push('无法定位该集产物目录');
      const shotsDir = layout?.shotsDir || '';
      const files = localShotFiles(shotsDir);
      if (state && !files.length) blockers.push(`本地没有分镜素材：${shotsDir}（先下载/生成分镜）`);

      const token = await loginToken(base, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
      if (blockers.length) return { ok: false, runId, blockers };

      const res = await httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token });
      const items = (res.json?.data?.items || []).slice().sort((a, b) => a.shotNo - b.shotNo);
      if (!items.length) return { ok: false, runId, blockers: [`读取分镜失败（HTTP ${res.status}）`] };
      // 某镜重做后本地可能还是旧视频：先换成平台最新的，再量时长、对字幕、出片。
      const synced = await refreshLocalShots({ base, token, shotsDir, shots: items });

      const epName = layout.epName || `ep${state.episodeNo}`;
      const episodeDir = layout.episodeDir;
      const fileOf = (shotNo) => {
        const name = `shot-${String(shotNo).padStart(2, '0')}.mp4`;
        const hit = files.find((f) => f.endsWith(`\\${name}`) || f.endsWith(`/${name}`));
        return hit || '';
      };

      const shots = items.map((shot) => {
        const file = fileOf(shot.shotNo) || '';
        return {
          shotNo: shot.shotNo,
          file,
          exists: Boolean(file),
          durationSec: file ? Number(probeVideoDurationSec(file)) || 0 : 0,
          scriptDurationSec: Number(shot.durationSeconds) || 0,
          prompt: shot.prompt || '',
          scriptExcerpt: shot.scriptExcerpt || '',
        };
      });
      const missing = shots.filter((s) => !s.exists).length;

      // 画幅档位：9:16 / 16:9 / 1:1 各有字号、行宽、边距
      const aspect = state?.settings?.aspect || state?.aspect || '9:16';
      const profile = resolveRenderProfile({ aspect, cfg });
      const asrCacheDir = join(episodeDir, '.asr');

      // 1) 字幕与时间轴
      const { cues, formats, warnings, totalSec } = await buildEpisodeCuesAsync(shots, {
        maxChars: Number(args?.maxChars) || profile.maxChars,
        asrCacheDir,
        asrModel: cfg.render.asrModel || 'auto',
      });
      warnings.unshift(...synced.warnings);
      // 若存在 Agent 给出的断句方案（epNN.subtitle-plan.json），优先采用
      const planFile = join(episodeDir, `${epName}.subtitle-plan.json`);
      if (existsSync(planFile)) {
        try {
          const plan = JSON.parse(readFileSync(planFile, 'utf8'));
          const planAt = statSync(planFile).mtimeMs;
          if ((plan.splits || []).some((s) => s.times?.length) && shots.some((s) => s.file && statSync(s.file).mtimeMs > planAt)) {
            warnings.push(`断句方案里写了具体时间，但之后有分镜换过视频，字幕时间可能对不上：请重新运行 myreels_subtitles 确认 ${epName}.subtitle-plan.json`);
          }
          const appliedPlan = await applySubtitlePlanAsync(shots, plan, {
            fontSize: profile.fontSize,
            wrap: profile.wrap,
            maxLines: profile.maxLines,
            asrCacheDir,
            asrModel: cfg.render.asrModel || 'auto',
          });
          if (appliedPlan.applied.length) {
            cues.length = 0;
            cues.push(...appliedPlan.cues);
            for (const p of appliedPlan.problems) warnings.push(p);
          }
        } catch (error) {
          warnings.push(`断句方案读取失败：${String(error?.message || error)}`);
        }
      }

      // 2) 素材包（srt + manifest + 操作说明）
      const packDir = join(episodeDir, 'edit-package');
      mkdirSync(packDir, { recursive: true });
      const srtPath = join(packDir, `${epName}.srt`);
      writeFileSync(srtPath, buildSrt(cues), 'utf8');
      writeFileSync(join(packDir, 'manifest.json'), JSON.stringify({
        runId,
        episodeId: state.episodeId,
        episodeNo: state.episodeNo,
        projectTitle: state.projectTitle,
        shotsDir,
        subtitle: srtPath,
        totalDurationSec: Number(totalSec.toFixed(3)),
        cueCount: cues.length,
        formats,
        warnings,
        shots: shots.map((s) => ({ shotNo: s.shotNo, file: s.file || null, durationSec: s.durationSec })),
      }, null, 2), 'utf8');
      writeFileSync(join(packDir, 'README.md'), [
        `# ${state.projectTitle} · ${epName} · 剪映素材包`,
        '',
        '成片已由插件生成；只有需要精修时才用这个包：',
        '',
        `1. 打开 \`${shotsDir}\`，按文件名排序，全选 shot-*.mp4 拖入剪映`,
        `2. 字幕面板 → 导入字幕 → \`${srtPath}\``,
        `3. 修完导出覆盖 \`${layout.finalPath}\``,
        '',
      ].join('\n'), 'utf8');

      // 3) 成片
  const finalMode = args?.final === true;
  const outPath = finalMode ? layout.finalPath : join(episodeDir, `${epName}.preview.mp4`);
  const noSubtitlePath = finalMode ? join(dirname(layout.finalPath), `${epName}.nosub.mp4`) : '';
  let archived = '';
  let archivedNoSubtitle = '';
  if (finalMode) {
    archived = archiveExisting(outPath, dirname(outPath), epName);
    archivedNoSubtitle = archiveExisting(noSubtitlePath, dirname(outPath), `${epName}.nosub`);
  }
      // 整集没有台词时字幕文件是空的，烧录必然失败：直接出不带字幕的成片。
      const burn = args?.subtitle !== false && cues.length > 0;
      const rendered = await renderEpisodeAsync(shots.filter((s) => s.exists).map((s) => s.file), outPath, {
        cfg,
        srtPath: burn ? srtPath : '',
        fontSize: Number(args?.fontSize) || profile.fontSize,
        marginV: Number(args?.marginV) || profile.marginV,
        marginH: profile.marginH,
        wrap: Number(args?.wrap) || profile.wrap,
        width: profile.width,
        height: profile.height,
        bold: cfg.render.subtitleBold !== false,
        outline: cfg.render.subtitleOutline ?? 0,
        shadow: cfg.render.subtitleShadow ?? 0,
        noSubtitlePath,
      });





      // 4) 检查单 + 修复清单
      const { rows, totalSec: indexTotal } = buildTimecodeIndex(shots, cues);
      const issues = [];
      for (const row of rows) {
        if (!row.exists) issues.push({ level: 'blocker', shotNo: row.shotNo, code: 'missing-file', detail: '本地缺少分镜素材' });
        if (!row.cues.length) issues.push({ level: 'warn', shotNo: row.shotNo, code: 'no-dialogue', detail: '该镜没有解析到台词' });
        if (row.durationSec && row.scriptDurationSec && Math.abs(row.durationSec - row.scriptDurationSec) > 1.5) {
          issues.push({ level: 'warn', shotNo: row.shotNo, code: 'duration-drift', detail: `实际 ${row.durationSec}s vs 脚本 ${row.scriptDurationSec}s` });
        }
      }
      // 重抽过仍保留的镜头进问题清单（warn），方便剪映里按镜号定位重点复核。
      for (const row of rows) {
        const rerolled = shotRerollRecord(state.shotRerolls, row.shotNo);
        if (rerolled.count > 0) {
          issues.push({ level: 'warn', shotNo: row.shotNo, code: 'rerolled', detail: `该镜已重抽 ${rerolled.count} 次（累计 ${rerolled.points} 点），建议剪映重点复核` });
        }
      }
      const reviewPath = join(episodeDir, `${epName}.review.md`);
      writeFileSync(reviewPath, [
        `# ${state.projectTitle} · ${epName} · 成片检查单`,
        '',
        `- 成片：\`${rendered.outPath}\`（${rendered.sizeMb} MB / ${rendered.durationSec.toFixed(1)}s，字幕${rendered.burned ? '已烧录' : '未烧录'}）`,
        `- 字幕：${cues.length} 条（\`${srtPath}\`）`,
        `- 镜头：${rows.filter((r) => r.exists).length}/${rows.length} 有素材，总时长 ${indexTotal.toFixed(1)}s`,
        `- 问题：blocker ${issues.filter((i) => i.level === 'blocker').length} / warn ${issues.filter((i) => i.level === 'warn').length}`,
        '',
        '## 镜头时间码（进剪映直接跳 mm:ss 定位）',
        '',
        '| 镜号 | 成片时间码 | 时长 | 字幕 | 首句台词 |',
        '| --- | --- | --- | --- | --- |',
        ...rows.map((r) => `| ${r.shotNo} | ${formatClock(r.startSec)}–${formatClock(r.endSec)} | ${r.durationSec || '-'}s | ${r.cues.length} | ${(r.cues[0]?.text || '').slice(0, 24)} |`),
        '',
        '## 问题清单',
        '',
        issues.length ? issues.map((i) => `- [${i.level}] 镜 ${i.shotNo} · ${i.code}：${i.detail}`).join('\n') : '- 无',
        '',
        '## 重抽记录与已知瑕疵',
        '',
        ...(() => {
          const lines = rerollReportLines(state.shotRerolls, args?.qualityNotes);
          return lines.length ? lines : ['- 无重抽记录、无已知瑕疵备注'];
        })(),
        '',
        '## 需要进剪映修的时候',
        '',
        `1. 打开 \`${shotsDir}\`，全选 shot-*.mp4 拖入剪映`,
        `2. 需要改字幕就导入 \`${srtPath}\`，或按上面的时间码定位`,
        `3. 修完导出覆盖 \`${layout.finalPath}\``,
        '',
        '> 分镜视频只负责生成，默认不做生成后抽帧验收、确认或重抽/抽卡；只有用户明确要求时才用 myreels_video_check 抽帧检查并报告，问题默认留剪映后期处理。',
        '',
      ].join('\n'), 'utf8');
      const repairPath = join(episodeDir, `${epName}.repair.json`);
      writeFileSync(repairPath, JSON.stringify({
        runId,
        episodeId: state.episodeId,
        episodeNo: state.episodeNo,
        projectTitle: state.projectTitle,
    finalVideo: rendered.outPath,
    ...(noSubtitlePath ? { noSubtitleVideo: noSubtitlePath } : {}),
        subtitle: srtPath,
        shotsDir,
        totalDurationSec: Number(indexTotal.toFixed(3)),
        cueCount: cues.length,
        formats,
        warnings,
        issues,
        shotRerolls: state.shotRerolls || {},
        qualityNotes: qualityNoteList(args?.qualityNotes),
        shots: rows.map((r) => ({
          shotNo: r.shotNo,
          startSec: Number(r.startSec.toFixed(3)),
          endSec: Number(r.endSec.toFixed(3)),
          durationSec: r.durationSec,
          file: r.file || null,
          cues: r.cues.map((c) => ({ start: Number(c.start.toFixed(3)), end: Number(c.end.toFixed(3)), text: c.text })),
        })),
      }, null, 2), 'utf8');

      if (state) {
        writeRunState(runId, {
          ...readRunState(runId),
          renderPath: rendered.outPath,
          renderSizeMb: rendered.sizeMb,
          renderDurationSec: rendered.durationSec,
          renderedAt: new Date().toISOString(),
          renderSource: finalMode ? 'ffmpeg-final' : 'ffmpeg-preview',
          subtitlePath: srtPath,
          noSubtitlePath: noSubtitlePath || undefined,
          reviewPath,
          repairPath,
        });
      }

      const result = {
        ok: true,
        runId,
        video: rendered.outPath,
        sizeMb: rendered.sizeMb,
        durationSec: rendered.durationSec,
        subtitleBurned: rendered.burned,
        cues: cues.length,
        shots: rows.length,
        missing,
        reviewPath,
        repairPath,
      editPackage: packDir,
      ...(archived ? { archived } : {}),
      ...(archivedNoSubtitle ? { archivedNoSubtitle } : {}),
      ...(noSubtitlePath ? { noSubtitleVideo: noSubtitlePath } : {}),
        formatsText: Object.entries(formats).map(([k, v]) => k + '=' + v).join(' '),
        warnings,
      };
      return JSON.parse(JSON.stringify(result));
    },
  });
}
