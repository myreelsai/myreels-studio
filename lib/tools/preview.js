import { mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_API, configOf } from '../config.js';
import { signMediaUrl, fetchMediaToken, isPlatformMediaUrl } from '../story/media.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { authStatus, credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, stateDir } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { resolveUserFileIdByUrl } from '../story/client.js';
import { variantContainerPriority } from '../story/variant-container.js';
import { runsRoot, slugify } from '../storage/layout.js';
import { runFfmpeg, probeDurationSec } from '../media/ffmpeg.js';
import { resolveAssetVoice, characterProfile, voiceCandidatesForCharacter, fetchVoiceLibrary, signedUserFileUrl, isPrivateMediaUrl, resolvePlayableVoiceUrl } from '../story/voice.js';
import { previewMediaDir, mediaCachePath, imageMimeOf, readCacheFile, writeCacheFile, loadMedia, pruneMediaCache } from '../story/preview-media-cache.js';
import { previewRootQuery, signPreviewMediaCapability } from '../core/preview-capability.js';

const safe = (value) => String(value || 'x').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 50);
// 单 tab 刷新复用另一侧缓存的有效期；缓存里是带签名的媒体地址，过期后回到全量重建。
const PREVIEW_CACHE_TTL_MS = 30 * 60 * 1000;
const PREVIEW_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const PREVIEW_DATA_SCHEMA = 2;

function esc(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function signedDownload(base, token, userFileId) {
  if (!userFileId) return '';
  const r = await httpJson(`${base}/api/v1/user-files/download/${userFileId}`, { token });
  return typeof r.json?.data === 'string' ? r.json.data : r.json?.data?.url || '';
}

const mapLimit = async (items, limit, worker) => {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  let next = 0;
  const run = async () => {
    while (true) {
      const index = next++;
      if (index >= list.length) return;
      results[index] = await worker(list[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), list.length) }, run));
  return results;
};

/** 平台 token 和 .webp 缩略图只对平台媒体有意义；外链图原样使用，否则 token 会随外链地址写进预览页。 */
const signedMediaUrl = (value, mediaToken, base, opts = {}) => {
  const plain = signMediaUrl(value, '', base);
  return isPlatformMediaUrl(plain) ? signMediaUrl(value, mediaToken, base, opts) : plain;
};

export default function createTool(config) {
  return defineTool({
    name: 'myreels_preview',
    description: '本地预览（免费）：把资产主图/变体、角色音色（可试听）和分镜视频整理成 HTML 画廊，不用打开故事台即可检查。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      episodeNo: { type: 'number', description: '只预览某一集（可空=整个项目所有集；60 集项目建议按集生成）' },
      scope: { type: 'string', description: 'assets / shots / all（默认 all）' },
      assetName: { type: 'string', description: '只预览某个资产（名字精确或包含匹配，可空；会单独生成一个文件，不影响全量预览）' },
      variantName: { type: 'string', description: '只预览某个造型/变体/物品（名字精确或包含匹配，可空；物品可单独用）' },
      shotNo: { type: 'number', description: '只预览某个分镜（分镜号，可空；会单独生成一个文件）' },
      outDir: { type: 'string', description: '输出目录（可空，默认 <工作区>/myreels-runs/.previews/<runId>）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          previewPath: { type: 'string' },
          assetsPath: { type: 'string' },
          shotsPath: { type: 'string' },
          previewFilePath: { type: 'string' },
          assets: { type: 'number' },
          shots: { type: 'number' },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, value) {
        const lines = [`preview ${value.runId}: ${value.ok ? 'ok' : '失败'}`];
        if (value.previewPath) lines.push(`- 预览: ${value.previewPath}`);
        if (value.previewFilePath) lines.push(`- 本机路径: ${value.previewFilePath}`);
        // 只交付本地文件路径：不再返回任何 URL，避免被拼成 http://127.0.0.1:<端口> 发出去
        for (const b of value.blockers || []) lines.push(`  · ${b}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args, ctx) {
      return buildPreview(ctx, args);
    },
  });
}


export async function buildPreview(config, args) {
      const cfg = configOf(config);
      // 令牌是在登录站点签发的，站点切换后配置快照可能滞后，这里以登录态为准。
      const sessionBase = String(authStatus().apiBaseUrl || '').replace(/\/+$/, '');
      const base = (sessionBase || cfg.apiBaseUrl || DEFAULT_API).replace(/\/+$/, '');
      const runId = String(args?.runId || '');
      const state = readRunState(runId);
      const blockers = [];
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      // 写进 HTML 的地址一律不带平台 token：平台媒体改走本地代理（图片读共享缓存，视频/音频由它跳转到签名地址）。
      const proxyMediaUrl = (value) => {
        const raw = String(value || '').trim();
        if (!isPlatformMediaUrl(raw)) return raw;
        const clean = new URL(raw);
        clean.searchParams.delete('token');
        const url = clean.toString();
        return `/plugins/myreels-studio/preview-media?${new URLSearchParams({ runId, cap: signPreviewMediaCapability(runId, url), url })}`;
      };
      const token = await loginToken(base, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
      // 单个资产/造型预览：只保留匹配项并写独立文件，避免覆盖整套预览
      const assetNameFilter = String(args?.assetName || '').trim();
      const variantNameFilter = String(args?.variantName || '').trim();
      const shotNoFilter = Number(args?.shotNo) || 0;
      const assetFilterOn = Boolean(assetNameFilter || variantNameFilter);
      const filteredPreview = assetFilterOn || shotNoFilter > 0;
      // 只预览资产/单个分镜时不需要拉另一侧数据，省请求
      const scope = shotNoFilter > 0 ? 'shots' : (assetFilterOn ? 'assets' : String(args?.scope || 'all'));
      let runs = [state].filter(Boolean);
      if (state?.projectId) {
        try {
          const all = readdirSync(stateDir())
            .filter((n) => n.endsWith('.json') && !n.includes('.tmp-'))
            .map((n) => readRunState(n.replace(/\.json$/, '')))
            .filter((s) => s?.projectId === state.projectId && s?.episodeId);
          if (all.length) {
            const seen = new Set();
            runs = all.filter((s) => {
              const key = String(s.episodeId);
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            }).sort((a, b) => Number(a.episodeNo || 0) - Number(b.episodeNo || 0));
          }
        } catch {
          /* keep current run */
        }
      }
      const requestedEpisode = Number(args?.episodeNo || 0);
      if (requestedEpisode > 0) runs = runs.filter((s) => Number(s.episodeNo) === requestedEpisode);
      let previewEpisodes = runs.map((s) => ({
        episodeNo: Number(s.episodeNo) || 0,
        episodeId: String(s.episodeId || ''),
      })).filter((e) => e.episodeNo > 0 && e.episodeId);
      if (state?.projectId && token) {
        try {
          const er = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/episodes?page=1&limit=200`, { token });
          const items = Array.isArray(er.json?.data?.items) ? er.json.data.items : [];
          if (er.status === 200 && items.length) {
            previewEpisodes = items
              .map((e) => ({ episodeNo: Number(e.episodeNo) || 0, episodeId: String(e.id || e.episodeId || '') }))
              .filter((e) => e.episodeNo > 0 && e.episodeId)
              .sort((a, b) => a.episodeNo - b.episodeNo);
          }
        } catch {
          /* fall back to local runs */
        }
      }
      if (requestedEpisode > 0) previewEpisodes = previewEpisodes.filter((e) => e.episodeNo === requestedEpisode);
      const defaultPreviewDir = join(runsRoot(), '.previews', runId);
      const outDir = String(args?.outDir || defaultPreviewDir);
      // 单资产/单分镜预览不会走 mediaDir 的创建分支，先确保目录存在，否则首次生成会 ENOENT
      mkdirSync(outDir, { recursive: true });
      const mediaDir = join(outDir, 'media');
      // 成片 tab：直接列本地已出的成片/预览片，能播就内嵌播放，播不了给出文件路径
      // 产物目录用的是 slugify 后的剧名；兼容历史上按原剧名建的目录
      const titleRaw = String(state?.projectTitle || '').trim();
const titleDirs = [...new Set([slugify(titleRaw || state?.projectId || '', 'project'), titleRaw].filter(Boolean))];
const filmDirs = new Set(titleDirs.map((titleDir) => join(runsRoot(), titleDir, '成片')));
const LOCAL_FINAL_FILM_RE = /^ep\d+(?:\.nosub)?\.mp4$/i;
// 预览 HTTP 路由没有 Agent 会话上下文时，runsRoot() 可能回退到另一个 DSH 工作区；
// 本地 run state 里记录了成片的真实路径，优先把这些目录也纳入扫描，避免成片 tab 假空。
for (const run of runs) {
  const rp = String(run?.renderPath || '');
  const rpName = rp.split(/[\\/]/).pop() || '';
  if (/(?:^|[\\/])成片(?:[\\/]|$)/.test(rp) && LOCAL_FINAL_FILM_RE.test(rpName)) filmDirs.add(dirname(rp));
}
const finalFilms = [];
      const addFilm = (file, kind) => {
        try {
          const info = statSync(file);
          if (!info.isFile()) return;
          const base = file.split(/[\\/]/).pop();
          const epMatch = base.match(/^ep(\d+)/i);
    finalFilms.push({
      file,
      kind,
      noSubtitle: /\.nosub\.mp4$/i.test(base),
      episodeNo: epMatch ? Number(epMatch[1]) : 0,
            size: info.size,
            mtime: info.mtime,
            ino: Number(info.ino) || 0,
          });
        } catch {
          /* 文件不存在或没权限，跳过 */
        }
      };
for (const dir of filmDirs) {
  try {
    for (const name of readdirSync(dir)) {
      if (LOCAL_FINAL_FILM_RE.test(name)) addFilm(join(dir, name), '成片');
    }
  } catch {
          /* 还没出过成片 */
        }
      }
      // 同一集可能在 slugify 目录与历史原剧名目录各有一份 → 按 inode 去重
      const seenIno = new Set();
      for (let i = finalFilms.length - 1; i >= 0; i -= 1) {
        const key = finalFilms[i].ino || `${finalFilms[i].file}|${finalFilms[i].size}`;
        if (seenIno.has(key)) finalFilms.splice(i, 1);
        else seenIno.add(key);
      }
      // 指定单集预览时只列该集成片（与资产/分镜两个 tab 的集过滤保持一致）
      if (requestedEpisode > 0) {
        for (let i = finalFilms.length - 1; i >= 0; i -= 1) {
          if (finalFilms[i].episodeNo !== requestedEpisode) finalFilms.splice(i, 1);
        }
      }
      // 按分集升序；解析不出集号的排最后，同集按修改时间倒序
finalFilms.sort((a, b) => {
        const aNo = a.episodeNo > 0 ? a.episodeNo : Number.MAX_SAFE_INTEGER;
        const bNo = b.episodeNo > 0 ? b.episodeNo : Number.MAX_SAFE_INTEGER;
        if (aNo !== bNo) return aNo - bNo;
  return b.mtime - a.mtime;
});
const filmDir = finalFilms[0] ? dirname(finalFilms[0].file) : [...filmDirs][0];
      // 单资产预览不动整套预览的 media 目录，避免影响已生成的全量页面
      if (!filteredPreview) {
        rmSync(mediaDir, { recursive: true, force: true });
        mkdirSync(mediaDir, { recursive: true });
      }
      // scope=assets/shots 时只重建当前 tab，另一侧用最近一次构建的卡片数据补上；
      // 没有可用缓存（首次/过期）则自动退回两侧都重建，避免出一半空白页面。
      const cacheFile = join(outDir, 'preview-data.json');
      // 按集过滤的预览只覆盖部分数据，不读写整项目缓存，避免污染其它集的缓存。
      const cacheable = requestedEpisode <= 0 && !filteredPreview;
      const cached = cacheable ? (() => {
        if (scope === 'all') return null;
        try {
          const parsed = JSON.parse(readFileSync(cacheFile, 'utf8')) || null;
          return parsed && parsed.schema === PREVIEW_DATA_SCHEMA ? parsed : null;
        } catch {
          return null;
        }
      })() : null;
      const sideFresh = (stamp) => {
        const at = Date.parse(String(stamp || ''));
        return Number.isFinite(at) && Date.now() - at <= PREVIEW_CACHE_TTL_MS;
      };
      // 每一侧单独记时间戳：只刷新资产不会延长分镜缓存的寿命，反之亦然。
      const cachedAssetsFresh = Boolean(cached) && sideFresh(cached.assetsAt || cached.at);
      const cachedShotsFresh = Boolean(cached) && sideFresh(cached.shotsAt || cached.at);
      const wantAssets = cacheable
        ? (scope === 'all' || scope === 'assets' || (scope === 'shots' && !cachedShotsFresh))
        : (scope === 'all' || scope === 'assets');
      const wantShots = cacheable
        ? (scope === 'all' || scope === 'shots' || (scope === 'assets' && !cachedAssetsFresh))
        : (scope === 'all' || scope === 'shots');

      const mediaToken = token ? await fetchMediaToken(base, token) : '';
      // 复用另一侧缓存时，把媒体地址里的 token 换成这次新取的，避免缓存图/视频因签名过期打不开。
      const resignUrl = (value) => {
        const raw = String(value || '');
        if (!mediaToken || !isPlatformMediaUrl(raw)) return raw;
        const parsed = new URL(raw);
        parsed.searchParams.set('token', mediaToken);
        return parsed.toString();
      };
      const resignCard = (card) => ({
        ...card,
        ...(card?.src ? { src: resignUrl(card.src) } : {}),
        ...(card?.full ? { full: resignUrl(card.full) } : {}),
      });
      const resignAssetGroup = (group) => ({ ...group, cards: (group?.cards || []).map(resignCard), candidates: (group?.candidates || []).map(resignCard) });
      const resignVoiceCard = (card) => ({ ...card, ...(card?.audioUrl ? { audioUrl: resignUrl(card.audioUrl) } : {}) });
      const resignShotCard = (card) => ({
        ...card,
        ...(card?.videoUrl ? { videoUrl: resignUrl(card.videoUrl) } : {}),
        ...(card?.poster ? { poster: resignUrl(card.poster) } : {}),
      });

      let assetCards = [];
      let voiceCards = [];
      let shotCards = [];
      let assetsFetchOk = true;
      let shotsFetchOk = true;
      if (state && token && !blockers.length && wantAssets) {
        const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token });
        assetsFetchOk = assetsRes.status === 200;
        const assetItems = Array.isArray(assetsRes.json?.data?.items) ? assetsRes.json.data.items : [];
        const assetCardsResult = await mapLimit(assetItems, 6, async (asset) => {
          const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${asset.id}/variants`, { token });
          const variants = vs.json?.data?.items || [];
          const cards = [];
          const variantCards = [];
          const isCollection = asset.assetType === 'item' || asset.assetType === 'creature';
          if (!isCollection) {
          if (asset.referenceUserFileId || asset.referenceImageUrl) {
            const thumbSource = String(asset.referenceImageUrl || '');
            // 历史脏数据：主图可能被设成音频文件，不该当图片卡片
            const mainIsAudio = /\.(mp3|wav|m4a|aac|ogg|flac)(?:\?|$)/i.test(thumbSource);
            const thumbUrl = thumbSource ? signedMediaUrl(thumbSource, mediaToken, base, { webp: true }) : '';
            const fullUrl = thumbSource ? signedMediaUrl(thumbSource, mediaToken, base) : '';
            if (!mainIsAudio) {
              if (thumbUrl) cards.push({ label: '主图', file: '', src: thumbUrl, full: fullUrl, url: '' });
              else if (fullUrl) cards.push({ label: '主图', file: '', src: fullUrl, full: fullUrl, url: '' });
              else if (asset.referenceUserFileId) {
                const mainUrl = await signedDownload(base, token, asset.referenceUserFileId).catch(() => '');
                if (mainUrl) cards.push({ label: '主图', file: '', src: signedMediaUrl(mainUrl, mediaToken, base, { webp: true }), full: mainUrl, url: '' });
              }
            }
          }
          }
          const candidateCards = [];
          const seenCandidateFiles = new Set();
          // 当前正在用的图（主图 + 在用变体）不进候选区，避免和卡片重复
          const usedFiles = new Set();
          {
            const mainKey = String(asset.referenceImageUrl || '').split('?')[0].split('/').pop();
            if (mainKey) usedFiles.add(mainKey);

            for (const v of variants) {
              if (String(v.variantType || '') === 'asset_candidate' || String(v.variantType || '') === 'variant_candidate') continue;
              const key = String(v.imageUrl || '').split('?')[0].split('/').pop();
              if (key) usedFiles.add(key);

            }
          }
          for (const v of variants) {
            if (!v.userFileId && !v.imageUrl && !v.thumbnailUrl) continue;
            const isCandidate =
              String(v.variantType || '').toLowerCase() === 'asset_candidate'
              || String(v.variantType || '').toLowerCase() === 'variant_candidate'
              || String(v.metadata?.displayScope || '').toLowerCase() === 'asset_candidate'
              || String(v.metadata?.source || '') === 'story_workbench_asset_candidate'
              || v.metadata?.autoArchived === true;
            if (isCandidate) {
              // 候选/旧图快照全部保留并展示，不参与主图/变体判断
              // 去重键以原图为主（缩略图文件名可能不同，不能当身份）
              const source = String(v.thumbnailUrl || v.imageUrl || '');
              const idSource = String(v.imageUrl || v.thumbnailUrl || '');
              if (/\.(mp3|wav|m4a|aac|ogg|flac)(?:\?|$)/i.test(source)) continue; // 音频不进图片候选
              const key = idSource.split('?')[0].split('/').pop() || '';
              const fileKey = v.userFileId ? `file:${v.userFileId}` : '';
              if (source && (key || fileKey) && !(key && usedFiles.has(key)) && !seenCandidateFiles.has(key || fileKey)) {
                seenCandidateFiles.add(key || fileKey);
                const thumbUrl = signedMediaUrl(source, mediaToken, base, { webp: true });
                const fullUrl = signedMediaUrl(source, mediaToken, base);
                const at = String(v.createdAt || v.created_at || '').slice(0, 16);
                const fileTail = (key || '').replace(/\.[a-z]+$/i, '').slice(-6);
                const label = String(v.metadata?.displayName || v.metadata?.archivedName
                  || (at ? `候选快照 · ${at.slice(5)}${fileTail ? ` · ${fileTail}` : ''}` : '候选快照'));
                if (thumbUrl || fullUrl) candidateCards.push({ label, at, ts: Date.parse(String(v.createdAt || v.created_at || '')) || 0, src: thumbUrl || fullUrl, full: fullUrl || thumbUrl });
              }
              continue;
            }
            if (!String(v.name || '').trim()) continue;
            // 音频文件不该当图片卡片（历史数据里语音变体的 imageUrl 可能是 mp3）
            if (/\.(mp3|wav|m4a|aac|ogg|flac)(?:\?|$)/i.test(String(v.thumbnailUrl || v.imageUrl || ''))) continue;
            const label = isCollection && String(v.variantType || '').toLowerCase() === 'default' ? asset.name : v.name;
            const thumbSource = String(v.thumbnailUrl || v.imageUrl || '');
            const thumbUrl = thumbSource ? signedMediaUrl(thumbSource, mediaToken, base, { webp: true }) : '';
            const fullUrl = thumbSource ? signedMediaUrl(thumbSource, mediaToken, base) : '';
            if (thumbUrl) {
              variantCards.push({ label, file: '', src: thumbUrl, full: fullUrl, url: '' });
              continue;
            }
            if (fullUrl) {
              variantCards.push({ label, file: '', src: fullUrl, full: fullUrl, url: '' });
              continue;
            }
            const url = v.userFileId ? await signedDownload(base, token, v.userFileId) : '';
            if (!url) continue;
            variantCards.push({ label, file: '', src: signedMediaUrl(url, mediaToken, base, { webp: true }), full: url, url: '' });
          }
          if (!cards.length && variantCards.length && !isCollection) {
            cards.push({ ...variantCards.shift(), label: '主图' });
          }
          cards.push(...variantCards);
          if (!cards.length) return null;
          // 物品/生物的「默认容器资产」本身不是实体，实体是它的变体，
          // 故事台也是把容器变体当卡片排在同一排，这里保持同样口径。
          const isContainer = isCollection && variantContainerPriority(asset, asset.assetType) < 2;
          candidateCards.sort((a, b) => b.ts - a.ts);
          return { name: asset.name || '', type: asset.assetType || '', isContainer, cards, candidates: candidateCards.slice(0, 12), candidateCount: candidateCards.length };
        });
        assetCards = assetCardsResult.filter(Boolean);
        // 角色音色：故事台里绑定的 voice 可能是参考音频 URL、用户上传音色文件或纯文字描述。
        // 未绑定的角色还要能"先试听候选、再决定绑哪个"，所以这里顺手取音色库。
        const voiceTargets = assetItems.filter((asset) => String(asset?.assetType || '') === 'character');
        const needCandidates = voiceTargets.some((asset) => !resolveAssetVoice(asset));
        const library = needCandidates ? await fetchVoiceLibrary(base, token, { lang: 'zh' }).catch(() => ({ voices: [] })) : { voices: [] };
        voiceCards = await Promise.all(voiceTargets.map(async (asset) => {
          const resolved = resolveAssetVoice(asset);
          const playable = await resolvePlayableVoiceUrl(base, token, resolved).catch(() => ({ url: '', missing: false }));
          const audioUrl = playable.url;
          const attributes = asset.attributes && typeof asset.attributes === 'object' ? asset.attributes : {};
          const profile = characterProfile(asset);
          const candidates = resolved ? [] : voiceCandidatesForCharacter(library.voices, profile, { limit: 5 })
            .filter((candidate) => candidate.url)
            .map((candidate) => ({
              pageId: candidate.pageId,
              title: candidate.title,
              version: candidate.version,
              reason: candidate.reason,
              audioUrl: candidate.url,
            }));
          return {
            name: String(asset.displayName || asset.name || ''),
            gender: String(attributes.gender || ''),
            age: String(attributes.age || ''),
            bound: Boolean(resolved),
            audioMissing: Boolean(playable.missing),
            voiceName: String(resolved?.voiceName || ''),
            mode: String(resolved?.mode || ''),
            audioUrl,
            text: resolved?.mode === 'description' ? String(resolved.voice || '') : '',
            candidates,
          };
        }));
      }

      if (state && token && !blockers.length && wantShots) {
        const episodeCards = await mapLimit(previewEpisodes, 4, async (episode) => {
          const cards = [];
          const shotsRes = await httpJsonPaged(`${base}/api/v1/story-episodes/${episode.episodeId}/shots`, { token }).catch(() => null);
          if (!shotsRes || shotsRes.status !== 200) shotsFetchOk = false;
          for (const shot of shotsRes?.json?.data?.items || []) {
            const latest = shot.outputs?.latestVideo || {};
            const userFileId = shot.userFileId || latest.userFileId;
            const title = String(shot.title || '');
            const groupMatch = title.match(/^分镜\s*(\d+)/);
            const groupNo = groupMatch ? groupMatch[1] : String(shot.shotNo);
            const segment = /（下）/.test(title) ? '下' : '上';
            const directUrl = signedMediaUrl(latest.url || shot.url || '', mediaToken, base);
            const url = directUrl || (userFileId ? await signedDownload(base, token, userFileId) : '');
            const poster = signedMediaUrl(latest.thumbnailUrl || shot.thumbnailUrl || '', mediaToken, base, { webp: true });
            cards.push({
              no: shot.shotNo,
              duration: shot.durationSeconds,
              title,
              groupNo,
              segment,
              episodeNo: episode.episodeNo,
              videoUrl: url,
              poster,
              prompt: shot.prompt || '',
            });
          }
          return cards;
        });
        shotCards = episodeCards.flat();
      }

      // 另一侧直接用缓存；本次抓取失败时也回退到缓存，避免一次网络抖动把旧数据清空。
      if (!wantAssets && Array.isArray(cached?.assetCards)) assetCards = cached.assetCards.map(resignAssetGroup);
      if (!wantAssets && Array.isArray(cached?.voiceCards)) voiceCards = cached.voiceCards.map(resignVoiceCard);
      if (!wantShots && Array.isArray(cached?.shotCards)) shotCards = cached.shotCards.map(resignShotCard);
      if (wantAssets && !assetsFetchOk && Array.isArray(cached?.assetCards)) assetCards = cached.assetCards.map(resignAssetGroup);
      if (wantAssets && !assetsFetchOk && Array.isArray(cached?.voiceCards)) voiceCards = cached.voiceCards.map(resignVoiceCard);
      if (wantShots && !shotsFetchOk && Array.isArray(cached?.shotCards)) shotCards = cached.shotCards.map(resignShotCard);

      // 资产/造型过滤（名字精确优先，其次包含匹配）
      if (assetNameFilter) {
        const exact = assetCards.filter((a) => a.name === assetNameFilter);
        const matched = exact.length ? exact : assetCards.filter((a) => a.name.includes(assetNameFilter));
        if (matched.length) {
          const names = new Set(matched.map((a) => a.name));
          assetCards = matched;
          // 音色卡片的 name 取的是 displayName，可能和资产名不完全一致，这里宽松匹配
          voiceCards = voiceCards.filter((v) => names.has(v.name) || String(v.name || '').includes(assetNameFilter));
        } else {
          blockers.push(`没有匹配的资产：${assetNameFilter}`);
          assetCards = [];
          voiceCards = [];
        }
      }
      if (variantNameFilter) {
        assetCards = assetCards
          .map((a) => ({
            ...a,
            cards: a.cards.filter((c) => c.label === variantNameFilter || c.label.includes(variantNameFilter)),
          }))
          .filter((a) => a.cards.length);
        if (!assetCards.length) blockers.push(`没有匹配的造型：${variantNameFilter}`);
      }
      // 资产被过滤后，音色卡只保留仍然存在的角色（单物品页不该出现别的角色音色）
      if (assetFilterOn && voiceCards.length) {
        voiceCards = voiceCards.filter((v) => assetCards.some((a) => {
          const vn = String(v.name || '');
          const an = String(a.name || '');
          return vn === an || (vn && an && (vn.includes(an) || an.includes(vn)));
        }));
      }
      if (shotNoFilter > 0) {
        const epNo = Number(state?.episodeNo) || requestedEpisode || 0;
        shotCards = shotCards.filter((s) => (
          (Number(s.no) === shotNoFilter || String(s.groupNo) === String(shotNoFilter))
          && (!epNo || Number(s.episodeNo) === epNo)
        ));
        if (!shotCards.length) blockers.push(`没有匹配的分镜：${shotNoFilter}`);
      }
      // 文件名带上资产名与造型名，避免「整卡」和「单造型」互相覆盖
      const assetSlug = [assetNameFilter, variantNameFilter]
        .filter(Boolean)
        .join('-')
        .replace(/[\\/:*?"<>|\s]+/g, '_')
        .slice(0, 60) || 'asset';

      const typeLabels = { character: '角色', scene: '场景', item: '物品', creature: '生物' };
      const typeOrder = ['character', 'scene', 'item', 'creature'];
      // 物品/生物：容器资产的变体合并成一排，避免同时出现两个「物品」标题
      const displayCards = [];
      for (const type of typeOrder) {
        const group = assetCards.filter((a) => a.type === type);
        if (!group.length) continue;
        if (type === 'item' || type === 'creature') {
          displayCards.push(...group.filter((a) => !a.isContainer));
          const merged = group.filter((a) => a.isContainer).flatMap((a) => a.cards);
          if (merged.length) {
            displayCards.push({ name: typeLabels[type] || type, type, isContainer: true, cards: merged });
          }
        } else {
          displayCards.push(...group);
        }
      }
// ===== 静态预览（DSH 文档预览）图片内嵌 =====
// DSH 文档预览默认静态沙箱：script-src 'none'、connect-src 'none'、img-src data:
// → 远程签名图加载不了、JS 也不执行。列表用平台自带 webp 缩略图内嵌 data: URI 直接显示；
//   点击放大用原生 <details>（不依赖 JS）：小页面/单资产页会把原图也内嵌（总预算内），点击看原图；
//   全量页/超出预算的卡片只有缩略图：点击把同一张缩略图全屏放大，看原图/视频/音色走「资产预览」面板。
const EMBED_THUMB_CONCURRENCY = 6;
const EMBED_ORIGINAL_MAX_CARDS = 24;
const EMBED_ORIGINAL_BUDGET_BYTES = 8 * 1024 * 1024;
const EMBED_SHRINK_OVER_CARDS = 60;
const EMBED_SHRINK_WIDTH = 360;
const imageDataUri = (url, buf) => `data:${imageMimeOf(url) || 'image/png'};base64,${buf.toString('base64')}`;
// 项目级共享缓存：同一项目跨集/跨 run 的缩略图、原图、音色都只下载一次。
const mediaCacheDir = previewMediaDir(runsRoot(), state?.projectId);
const thumbDataByUrl = new Map();
const fullDataByUrl = new Map();
const allPreviewCards = [...displayCards.flatMap((a) => a.cards || []), ...displayCards.flatMap((a) => a.candidates || [])];
const shrinkThumbs = allPreviewCards.length > EMBED_SHRINK_OVER_CARDS;
// 全量页图片多：不内嵌原图；缩略图临时失败时也不回退下载完整原图，避免 CDN 抖动时一次拉取大量 PNG。
const canEmbedOriginals = filteredPreview || allPreviewCards.length <= EMBED_ORIGINAL_MAX_CARDS;
if (allPreviewCards.length) {
  const thumbUrlOf = (c) => String(c?.src || '').trim();
  const fullUrlOf = (c) => String(c?.full || '').trim();
  // 全量页图多：把 720px 平台缩略图再缩到 360px 缓存起来，避免 HTML 膨胀到几十~上百 MB
  const shrinkThumb = (buf, file) => {
    if (!shrinkThumbs || !file) return buf;
    const smallPath = `${file.replace(/\.[a-z0-9]+$/i, '')}-${EMBED_SHRINK_WIDTH}.webp`;
    const small = readCacheFile(smallPath);
    if (small) return small;
    const srcPath = `${file}.src`;
    const tmpOut = `${smallPath}.tmp.webp`;
    try {
      mkdirSync(mediaCacheDir, { recursive: true });
      writeFileSync(srcPath, buf);
      runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-i', srcPath, '-vf', `scale='min(${EMBED_SHRINK_WIDTH},iw)':-2`, '-frames:v', '1', '-c:v', 'libwebp', '-quality', '70', tmpOut], 30000);
      const shrunk = readCacheFile(tmpOut);
      if (shrunk) { writeCacheFile(smallPath, shrunk); return shrunk; }
    } catch { /* fallback to original thumb */ } finally {
      try { rmSync(tmpOut, { force: true }); } catch { /* ignore */ }
      try { rmSync(srcPath, { force: true }); } catch { /* ignore */ }
    }
    return buf;
  };
  const thumbUrls = [...new Set(allPreviewCards.map(thumbUrlOf).filter((u) => /^https?:\/\//i.test(u)))];
  const fallbackFullByThumb = new Map();
  for (const c of allPreviewCards) { const t = thumbUrlOf(c); const f = fullUrlOf(c); if (t && f && !fallbackFullByThumb.has(t)) fallbackFullByThumb.set(t, f); }
  await mapLimit(thumbUrls, EMBED_THUMB_CONCURRENCY, async (url) => {
    const file = mediaCachePath(mediaCacheDir, url);
    let { status, buf } = await loadMedia(mediaCacheDir, url);
    let usedUrl = url;
    // 平台明确没有这张缩略图（404）时，任何页面都回退原图；原图进共享缓存，只会下载一次。
    if (!buf && (canEmbedOriginals || status === 404)) {
      const alt = fallbackFullByThumb.get(url) || '';
      if (alt && alt !== url) {
        ({ buf } = await loadMedia(mediaCacheDir, alt, { timeoutMs: 30000 }));
        usedUrl = alt;
      }
    }
    if (buf) {
      const small = shrinkThumb(buf, file);
      thumbDataByUrl.set(url, small === buf ? imageDataUri(usedUrl, buf) : `data:image/webp;base64,${small.toString('base64')}`);
    }
  });
  // 小页面/单资产页：把原图也内嵌（受总预算限制），点击放大能看原图；全量页只把缩略图放大
  if (canEmbedOriginals) {
    let budget = EMBED_ORIGINAL_BUDGET_BYTES;
    const skipped = new Set();
    for (const c of allPreviewCards) {
      const f = fullUrlOf(c);
      if (!/^https?:\/\//i.test(f)) continue;
      if (fullDataByUrl.has(f) || skipped.has(f)) continue;
      if (f === thumbUrlOf(c) && thumbDataByUrl.has(f)) { fullDataByUrl.set(f, thumbDataByUrl.get(f)); continue; }
      if (budget <= 0) continue;
      const { buf } = await loadMedia(mediaCacheDir, f, { timeoutMs: 30000, maxBytes: budget });
      if (!buf) { skipped.add(f); continue; }
      budget -= buf.length;
      fullDataByUrl.set(f, imageDataUri(f, buf));
    }
  }
}
// 分镜封面：平台缩略图内嵌为 data: URI，聊天文档预览（沙箱只放行 data: 图片）也能显示。
const shotPosterData = new Map();
{
  const posterUrls = [...new Set(shotCards.map((s) => String(s.poster || '').trim()).filter((u) => /^https?:\/\//i.test(u)))];
  await mapLimit(posterUrls, EMBED_THUMB_CONCURRENCY, async (url) => {
    const { buf } = await loadMedia(mediaCacheDir, url);
    if (buf) shotPosterData.set(url, imageDataUri(url, buf));
  });
}
const thumbSrcFor = (c) => thumbDataByUrl.get(String(c?.src || '').trim()) || '';
const fullSrcFor = (c) => fullDataByUrl.get(String(c?.full || '').trim()) || '';
const zoomCardHtml = (c, label, { figId = '', figClass = '', captionHtml = '' } = {}) => {
  const thumb = thumbSrcFor(c);
  const rawSrc = proxyMediaUrl(String(c?.src || c?.file || c?.url || ''));
  const full = fullSrcFor(c);
  const fullProxy = proxyMediaUrl(String(c?.full || ''));
  const figAttrs = `${figId ? ` id="${esc(figId)}"` : ''}${figClass ? ` class="${esc(figClass)}"` : ''}`;
  if (!thumb) {
    // 构建时没拿到缩略图：文字垫底，面板里仍会经代理再试一次，点击可看原图。
    return `<figure${figAttrs}><div class="thumb"><div class="thumb-loading"><span>缩略图暂不可用</span></div><img src="${esc(rawSrc)}" data-full="${esc(fullProxy)}" loading="eager" title="点击放大"></div>${captionHtml}</figure>`;
  }
  if (full && full !== thumb) {
    return `<figure${figAttrs}><details class="zoom"><summary class="thumb"><img src="${esc(thumb)}" alt="${esc(label)}" title="点击放大原图"><span class="zoom-full"><img src="${esc(full)}" alt=""></span></summary></details>${captionHtml}</figure>`;
  }
  // 只有缩略图：点击时同一张图原地变成全屏浮层（不重复内嵌 data:，HTML 不会翻倍）
  return `<figure${figAttrs}><details class="zoom single"><summary class="thumb"><img src="${esc(thumb)}" data-full="${esc(fullProxy)}" alt="${esc(label)}" title="点击放大"></summary></details>${captionHtml}</figure>`;
};
const originalsAllEmbedded = displayCards.flatMap((a) => a.cards || []).every((c) => {
  const f = String(c?.full || '').trim();
  return !/^https?:\/\//i.test(f) || fullDataByUrl.has(f);
});
// ===== 静态预览（DSH 文档预览）音色试听内嵌 =====
// DSH 文档预览的静态模式（未开启交互预览/开发者工具）会给页面加 CSP：script-src 'none'、media-src data: ——
// 远程签名的 <audio src="https://..."> 会被浏览器直接拦掉（MEDIA_ELEMENT_ERROR: Media load rejected，错误码 4），
// 表现就是图片能看、音色点了没声音；交互预览（blob iframe）没有这条 CSP，远程音频能正常播放。
// 音色样本一般只有 5~10 秒（几十~一百多 KB），这里把已绑定音色的音频内嵌成 data: URI：
//   · 小文件（≤ VOICE_EMBED_MAX_BYTES）原样内嵌；
//   · 更大的（旧的长上传/长生成音频）用 ffmpeg 压成 mp3 单声道 48k / 最多 30 秒的试听版再内嵌；
//   · 总预算 VOICE_EMBED_BUDGET_BYTES，超出或失败的改用代理/公有地址（面板里仍可放）。
// 内嵌结果按音频路径缓存在项目级 voice-embed-cache.json，避免每次重建、每换一集都下载/转码；不塞进 preview-data.json（保持缓存小）。
const VOICE_EMBED_MAX_BYTES = 600 * 1024;
const VOICE_EMBED_BUDGET_BYTES = 8 * 1024 * 1024;
const VOICE_EMBED_MAX_SEC = 30;
const VOICE_EMBED_CACHE_MAX_CHARS = 12 * 1024 * 1024;
{
  const mimeOfAudio = (url) => {
    const m = /\.(mp3|wav|m4a|aac|ogg|flac)(?:[?#]|$)/i.exec(String(url || ''));
    const ext = (m?.[1] || 'mp3').toLowerCase();
    return ext === 'wav' ? 'audio/wav' : ext === 'm4a' ? 'audio/mp4' : ext === 'aac' ? 'audio/aac' : ext === 'ogg' ? 'audio/ogg' : ext === 'flac' ? 'audio/flac' : 'audio/mpeg';
  };
  const transcodeVoiceForEmbed = (buf, tag) => {
    const src = join(outDir, `.voice-embed-src-${tag}`);
    const dst = join(outDir, `.voice-embed-short-${tag}.mp3`);
    try {
      writeFileSync(src, buf);
      runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-t', String(VOICE_EMBED_MAX_SEC), '-vn', '-ac', '1', '-ar', '24000', '-b:a', '48k', dst], 60000);
      if (existsSync(dst) && statSync(dst).size > 0) return readFileSync(dst);
      return null;
    } catch { return null; } finally {
      try { rmSync(src, { force: true }); } catch { /* ignore */ }
      try { rmSync(dst, { force: true }); } catch { /* ignore */ }
    }
  };
  const audioCachePath = join(mediaCacheDir, 'voice-embed-cache.json');
  let audioCache = {};
  try { audioCache = JSON.parse(readCacheFile(audioCachePath)) || {}; } catch { audioCache = {}; }
  let audioCacheDirty = false;
  let audioBudgetLeft = VOICE_EMBED_BUDGET_BYTES;
  const embedTargets = voiceCards.filter((v) => v.bound && !v.audioDataUrl && /^https?:\/\//i.test(String(v.audioUrl || '')));
  for (const card of embedTargets) {
    if (audioBudgetLeft <= 0) break;
    let cacheKey = '';
    try { cacheKey = new URL(card.audioUrl).pathname; } catch { cacheKey = ''; }
    const hit = cacheKey ? audioCache[cacheKey] : null;
    if (hit && typeof hit.dataUrl === 'string' && hit.dataUrl.startsWith('data:audio/')) {
      if (hit.dataUrl.length <= audioBudgetLeft) { card.audioDataUrl = hit.dataUrl; audioBudgetLeft -= hit.dataUrl.length; continue; }
      continue; // 缓存里已是最小试听版仍放不下：不再下载/转码，交给后面的远程兜底
    }
    const { buf: original } = await loadMedia(mediaCacheDir, card.audioUrl, { timeoutMs: 30000 });
    if (!original) continue;
    let buf = original;
    let mime = mimeOfAudio(card.audioUrl);
    if (original.length > VOICE_EMBED_MAX_BYTES) {
      const short = transcodeVoiceForEmbed(original, `${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
      if (!short) continue; // 压缩失败：保留远程 URL
      buf = short;
      mime = 'audio/mpeg';
    }
    const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
    if (dataUrl.length > audioBudgetLeft) continue;
    card.audioDataUrl = dataUrl;
    audioBudgetLeft -= dataUrl.length;
    if (cacheKey) { audioCache[cacheKey] = { dataUrl, at: new Date().toISOString() }; audioCacheDirty = true; }
  }
  if (audioCacheDirty) {
    try {
      const kept = {};
      let total = 0;
      for (const [key, value] of Object.entries(audioCache).sort((a, b) => String(b[1]?.at || '').localeCompare(String(a[1]?.at || '')))) {
        const len = String(value?.dataUrl || '').length;
        if (!len || total + len > VOICE_EMBED_CACHE_MAX_CHARS) continue;
        kept[key] = value;
        total += len;
      }
      writeCacheFile(audioCachePath, JSON.stringify(kept));
    } catch { /* 缓存写失败不影响预览 */ }
  }
}
pruneMediaCache(mediaCacheDir);
const staticHint = originalsAllEmbedded
  ? ''
  : '<div class="zhint">缩略图和音色已内嵌；原图、分镜视频、音色绑定请到左栏【MyReels Studio】→ 项目右侧【资产预览】。</div>';
// 分镜视频走本地代理，只有面板里能播；文档预览里说明去哪儿看，避免只看到放不出来的播放器。
const shotHint = shotCards.some((s) => s.videoUrl)
  ? '<div class="zhint shotDocHint">文档预览里不能内嵌播放：交互预览下点分镜封面右下角「播放」（会下载这一镜到本地后用系统播放器打开），或点击左栏【MyReels Studio】→ 找到项目 → 点击右侧【资产预览】在面板里播放。</div>'
  : '';
let assetIndex = 0;
      const assetHtml = displayCards.length
        ? typeOrder.map((type) => {
            const group = displayCards.filter((a) => a.type === type);
            if (!group.length) return '';
            const cardsHtml = group.map((a) => {
              assetIndex += 1;
              const heading = a.isContainer ? '' : `<h2>${esc(a.name)} <small>${esc(a.type)}</small></h2>`;
              const cands = a.candidates || [];
              const candHtml = cands.length
                ? `<details class="cands"><summary>候选快照 ${a.candidateCount} 张${a.candidateCount > cands.length ? `（仅显示最近 ${cands.length} 张）` : ''}（历史图都会保留，切回用 myreels_asset_apply）</summary><div class="cgrid">${cands.map((c) => zoomCardHtml(c, c.label, { figClass: 'cand-fig', captionHtml: `<figcaption>${esc(c.label)}<br><small>${esc(c.at)}</small></figcaption>` })).join('')}</div></details>`
                : '';
              return `<section id="asset-${assetIndex}">${heading}<div class="grid">${a.cards.map((c, cardIndex) => zoomCardHtml(c, c.label === '主图' ? a.name : c.label, { figId: `asset-${assetIndex}-card-${cardIndex + 1}`, captionHtml: `<figcaption>${esc(c.label === '主图' ? a.name : c.label)}</figcaption>` })).join('')}</div>${candHtml}</section>`;
            }).join('');
            return `<h2 id="type-${type}">${typeLabels[type] || type}</h2>` + cardsHtml;
          }).join('')
        : '<p class="empty">没有可预览的资产图。</p>';
      const previewProjectTitle = String(state?.projectTitle || state?.title || '').split(' · ')[0].trim() || '项目';
      const voiceHtml = voiceCards.length
        ? '<h2 id="voice">角色音色（试听）</h2><div class="vbanner" role="note"><strong>已绑定角色可在此试听</strong><br>绑定或更换音色请到左栏【MyReels Studio】→ 项目「' + esc(previewProjectTitle) + '」→【资产预览】。</div><div id="voice-note" class="vnote" style="display:none"></div><div class="voices">' + voiceCards.map((v, index) => {
          const modeLabel = v.mode === 'audio_url' ? '参考音频' : v.mode === 'description' ? '文字描述' : v.mode === 'voice_id' ? '音色ID' : v.mode;
          const meta = v.bound
            ? `已绑定：${esc(v.voiceName || v.text || '已绑定')}${modeLabel ? `（${esc(modeLabel)}）` : ''}`
            : '未绑定：请前往资产预览页绑定音色（此页不显示或试听推荐音色）';
          // 文档预览静态模式只允许 media-src data:：已绑定音色优先用内嵌的 audioDataUrl（见上面的音色内嵌块）
          const audioSrc = v.bound ? String(v.audioDataUrl || proxyMediaUrl(v.audioUrl) || '') : '';
          const audio = audioSrc ? `<audio controls preload="${audioSrc.startsWith('data:') ? 'metadata' : 'none'}" src="${esc(audioSrc)}"></audio>` : '';
          const textLine = v.bound && !audioSrc && v.text ? `<div class="vtext">${esc(v.text)}</div>` : '';
          const missing = v.bound && v.audioMissing
            ? '<div class="vwarn">⚠ 绑定的音频文件已丢失（可能被删除），请前往资产预览页解绑后重新生成或上传</div>'
            : '';
          return `<div class="voice ${v.bound ? '' : 'unbound'}" id="voice-${index + 1}"><div class="vname">${esc(v.name || `角色 ${index + 1}`)} <small>${esc([v.gender, v.age].filter(Boolean).join('·'))}</small></div><div class="vmeta">${meta}</div>${missing}${audio}${textLine}</div>`;
        }).join('') + '</div>'
        : '';
      const voiceNav = voiceCards.length
        ? '<strong>音色</strong>' + voiceCards.map((v, index) => `<a class="sub" href="#voice-${index + 1}">${esc(v.name || `角色 ${index + 1}`)}${v.bound ? '' : ' · 未绑定'}</a>`).join('')
        : '';
      // 仅当本 HTML 是嵌在任务列表面板 iframe 里时启用交互音色区：给 html 加 panel-mode，
      // 从同源 /voice-state 取最新状态重渲染完整卡片（绑定/生成/上传/解绑/推荐音色试听）。
      // DSH 文档预览（右栏）是 blob:/about:srcdoc/file: 的沙箱 iframe：直接 return，
      // 保持服务端渲染的“仅已绑定角色试听 + 未绑定去资产预览”模式。
      // 注意面板 iframe 在 DSH Desktop 里走 dsh-app: 自定义协议（由 Electron 主进程带凭证转发到 host），
      // 在浏览器/WebUI 里才是 http(s):；所以不能按 http(s) 白名单判断，只能排除文档预览的协议。
      const voiceScript = `<script>(function(){var p=location.protocol;if(p==='blob:'||p==='file:'||p==='about:'||p==='data:') return;document.documentElement.classList.add('panel-mode');
  var box=document.getElementById('voice-live');
  if(!box) return;
  var RUN=box.getAttribute('data-run')||'';
  var LAST='';
  function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c];});}
  function modeLabel(m){return m==='audio_url'?'参考音频':(m==='description'?'文字描述':(m==='voice_id'?'音色ID':''));}
  function card(v,i){
    var meta=v.bound?('已绑定：'+esc(v.voiceName||v.text||'已绑定')+(modeLabel(v.mode)?('（'+esc(modeLabel(v.mode))+'）'):'')):'未绑定：不会注入参考音频，嗓音可能不一致（建议先绑定）';
    var player=v.audioUrl?('<audio controls preload="none" src="'+esc(v.audioUrl)+'"></audio>'):(v.text?('<div class="vtext">'+esc(v.text)+'</div>'):'');
    var missing=v.bound&&v.audioMissing?('<div class="vwarn">⚠ 绑定的音频文件已丢失（可能被删除），请解绑后重新生成或上传</div>'):'';
    var actions=v.bound?('<div><button class="vbtn danger" data-act="unbind" data-asset="'+esc(v.assetId)+'">解绑</button></div>'):('<div class="vup"><button class="vbtn" data-act="generate" data-asset="'+esc(v.assetId)+'">生成音色</button><label class="vbtn file" data-role="upload">上传自定义音色<input type="file" accept="audio/*" data-role="voice-file" data-asset="'+esc(v.assetId)+'"></label><span class="vupmsg"></span></div>');
    var cands='';
    if(!v.bound&&v.candidates&&v.candidates.length){
      cands='<div class="cands"><div class="chint">候选音色（试听后点「绑定这个音色」，顺序即推荐顺序；也可以上传自己的音频）:</div>';
      for(var j=0;j<v.candidates.length;j++){
        var c=v.candidates[j];
        cands+='<div class="cand"><div class="ctitle">'+esc(c.title)+' <small>#'+esc(c.pageId)+'</small></div><div class="creason">'+esc(c.reason||'')+'</div>'+(c.audioUrl?('<audio controls preload="none" src="'+esc(c.audioUrl)+'"></audio>'):'')+'<div class="candact"><button class="vbtn" data-act="bind" data-asset="'+esc(v.assetId)+'" data-page="'+esc(c.pageId)+'">绑定这个音色</button></div></div>';
      }
      cands+='</div>';
    }
    return '<div class="voice '+(v.bound?'':'unbound')+'" id="voice-'+(i+1)+'"><div class="vname">'+esc(v.name||('角色 '+(i+1)))+' <small>'+esc([v.gender,v.age].filter(Boolean).join('·'))+'</small></div><div class="vmeta">'+meta+'</div>'+missing+player+actions+cands+'</div>';
  }
  function render(list){
    if(!list||!list.length){box.innerHTML='';return;}
    var html='<h2 id="voice">角色音色（试听）</h2><div class="voices">';
    for(var i=0;i<list.length;i++) html+=card(list[i],i);
    box.innerHTML='<div id="voice-note" class="vnote" style="display:none"></div>'+html+'</div>';
  }
  function post(path,body){
    return fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}).then(function(r){return r.json();}).catch(function(e){return {ok:false,error:String(e)};});
  }
  function note(msg){ // 内嵌页面里 alert/confirm 可能被浏览器拦掉，统一用页面内提示
    LAST=msg||'';
    var el=document.getElementById('voice-note');
    if(el){el.textContent=LAST;el.style.display=LAST?'block':'none';}
    if(LAST)console.warn('[myreels voice]',LAST);
  }
  function load(){
    fetch('/plugins/myreels-studio/voice-state?runId='+encodeURIComponent(RUN)+'&_='+Date.now(),{cache:'no-store'}).then(function(r){return r.json();}).then(function(j){
      if(!j||!j.ok){console.warn('voice-state failed',j&&j.error);note('音色状态加载失败：'+((j&&j.error)||'未知错误')+'。请刷新面板或重新登录后再试');return;}
      render(j.characters);
      if(LAST){note(LAST.indexOf('正在刷新')>=0?LAST.replace('正在刷新…','已更新'):LAST);}
    }).catch(function(e){console.warn('voice-state failed',e);note('音色状态加载失败，请刷新面板或重新登录后再试');});
  }
  box.addEventListener('click',function(e){
    var t=e.target;
    var btn=t&&t.closest?t.closest('[data-act]'):null;
    if(!btn) return;
    var act=btn.getAttribute('data-act'), asset=btn.getAttribute('data-asset');
    var old=btn.textContent;
    if(act==='generate'){
      btn.disabled=true; btn.textContent='生成中…';
      var cardBox=btn.closest('.voice');
      var cardButtons=cardBox?cardBox.querySelectorAll('button'):[];
      for(var bi=0;bi<cardButtons.length;bi++) cardButtons[bi].disabled=true;
      var started=Date.now();
      note('正在生成音色（调用音频模型，通常 10~60 秒）…');
      post('/plugins/myreels-studio/voice/generate',{runId:RUN,assetId:asset}).then(function(r){
        btn.textContent=old;
        for(var k=0;k<cardButtons.length;k++) cardButtons[k].disabled=false;
        if(!r.ok){note('生成失败：'+(r.error||'未知错误'));return;}
        var secs=Math.round((Date.now()-started)/1000);
        note(r.warning?('已生成并绑定：'+(r.voiceName||'AI 音色')+'（'+secs+'s）；⚠ '+r.warning):('已生成并绑定：'+(r.voiceName||'AI 音色')+'（'+secs+'s），正在刷新…'));
        load();
      });
      return;
    }
    if(act==='unbind'&&!confirm('解除这个角色的音色绑定？')) return;
    btn.disabled=true; btn.textContent=act==='bind'?'绑定中…':'解绑中…';
    var req=act==='bind'
      ? post('/plugins/myreels-studio/voice/bind',{runId:RUN,assetId:asset,voicePageId:Number(btn.getAttribute('data-page')||0)})
      : post('/plugins/myreels-studio/voice/unbind',{runId:RUN,assetId:asset});
    req.then(function(r){
      if(!r.ok){note((act==='bind'?'绑定失败：':'解绑失败：')+(r.error||''));btn.disabled=false;btn.textContent=old;return;}
      note(act==='bind'?'音色已绑定，正在刷新…':'已解绑，正在刷新…');
      load();
    });
  });
  box.addEventListener('change',function(e){
    var input=e.target;
    if(!input||input.getAttribute('data-role')!=='voice-file')return;
    var file=input.files&&input.files[0];
    if(!file)return;
    var asset=input.getAttribute('data-asset');
    // 清空选择：否则再次选择同一个文件不会触发 change。
    input.value='';
    var msg=input.parentNode&&input.parentNode.parentNode?input.parentNode.parentNode.querySelector('.vupmsg'):null;
    if(String(file.type||'').indexOf('audio/')!==0){note('请选择音频文件（mp3/wav/m4a 等）');return;}
    if(file.size>20*1024*1024){note('音频超过 20MB，请先压缩');return;}
    if(msg)msg.textContent='上传中…';
    note('正在上传 '+file.name+'（'+Math.round(file.size/1024)+'KB）…');
    fetch('/plugins/myreels-studio/voice/upload?runId='+encodeURIComponent(RUN)+'&assetId='+encodeURIComponent(asset),{
      method:'POST',
      headers:{'Content-Type':file.type||'audio/mpeg','X-File-Name':encodeURIComponent(file.name)},
      body:file
    }).then(function(r){
      if(!r.ok&&r.status===413){throw new Error('音频超过 20MB 上限');}
      return r.text().then(function(txt){ try{return JSON.parse(txt);}catch(err){throw new Error('服务端返回异常（HTTP '+r.status+'）：'+String(txt).slice(0,160));} });
    }).then(function(j){
      if(!j||!j.ok){if(msg)msg.textContent='';note('上传失败：'+((j&&j.error)||'未知错误'));return;}
      if(msg)msg.textContent='已绑定 '+j.voiceName;
      note('已绑定 '+(j.voiceName||'音色')+(j.inVoiceFolder?'（已存入项目音色文件夹，故事台可见）':'（没找到项目音色文件夹，故事台里可能看不到）')+'，正在刷新…');
      load();
    }).catch(function(err){
      if(msg)msg.textContent='';
      note('上传失败：'+String(err&&err.message||err));
    });
  });
  load();
})();</script>`;
      const episodeGroups = [];
      for (const s of shotCards) {
        let episode = episodeGroups.find((e) => e.no === s.episodeNo);
        if (!episode) {
          episode = { no: s.episodeNo, storyboards: [] };
          episodeGroups.push(episode);
        }
        let group = episode.storyboards.find((g) => g.no === s.groupNo);
        if (!group) {
          group = { no: s.groupNo, items: [] };
          episode.storyboards.push(group);
        }
        group.items.push(s);
      }
      const shotPosterSrc = (s) => (s.poster ? (shotPosterData.get(s.poster) || proxyMediaUrl(s.poster)) : '');
      const shotOpenLink = (s) => {
        if (!s.videoUrl) return '';
        // 文档预览里只有内嵌封面能显示；没取到就用纯色底，不放坏图。
        const poster = shotPosterData.get(s.poster) || '';
        const href = `/plugins/myreels-studio/open-media?runId=${encodeURIComponent(runId)}&episodeNo=${encodeURIComponent(s.episodeNo)}&shotNo=${encodeURIComponent(s.no)}&${previewRootQuery(runId, runsRoot())}`;
        return `<a class="shot-play${poster ? '' : ' shot-play-noposter'}" href="${esc(href)}" data-open-shot="${esc(s.no)}">${poster ? `<img src="${esc(poster)}" alt="${esc(s.title || `分镜 ${s.no}`)}">` : ''}<span class="shot-playbadge">播放</span></a><span class="open-status"></span>`;
      };
      const shotHtml = episodeGroups.length
        ? episodeGroups.map((ep) => `<h2 id="episode-${esc(ep.no)}">第 ${esc(ep.no)} 集</h2><div class="shot-grid">` + ep.storyboards.map((g) => `<div class="shot-group"><h3 id="storyboard-${esc(ep.no)}-${esc(g.no)}">分镜 ${esc(g.no)}</h3>` + g.items.map((s) => `<section id="shot-${esc(ep.no)}-${esc(s.no)}"><h4>${esc(s.title || `分镜 ${s.no}`)} <small>${esc(s.duration)}s</small></h4><div class="shot"><div class="shot-media">${s.videoUrl ? `<video class="shot-video" controls ${s.poster ? `preload="none" poster="${esc(shotPosterSrc(s))}"` : 'preload="metadata"'} src="${esc(proxyMediaUrl(s.videoUrl))}"></video>` : ''}${s.videoUrl ? shotOpenLink(s) : '<p class="empty">该分镜还没有视频。</p>'}</div><details><summary>提示词</summary><pre>${esc(s.prompt)}</pre></details></div></section>`).join('') + '</div>').join('') + '</div>').join('')
        : '<p class="empty">没有可预览的分镜。</p>';
      let navIndex = 0;
      const assetNav = typeOrder.map((type) => {
        const group = displayCards.filter((a) => a.type === type);
        if (!group.length) return '';
        const isCollectionNav = type === 'item' || type === 'creature';
        const links = group.map((a) => {
          navIndex += 1;
          if (isCollectionNav) {
            return a.cards.map((c, cardIndex) => `<a href="#asset-${navIndex}-card-${cardIndex + 1}">${esc(c.label)}</a>`).join('');
          }
          const subLinks = a.cards
            .map((c, cardIndex) => c.label === '主图'
              ? ''
              : `<a class="sub" href="#asset-${navIndex}-card-${cardIndex + 1}">${esc(c.label)}</a>`)
            .join('');
          return `<a href="#asset-${navIndex}">${esc(a.name)}</a>${subLinks}`;
        }).join('');
        return `<strong>${typeLabels[type] || type}</strong>${links}`;
      }).join('');
      const shotNav = episodeGroups.map((ep) => `<strong>第 ${esc(ep.no)} 集</strong>` + ep.storyboards.map((g) => `<a class="sub" href="#storyboard-${esc(ep.no)}-${esc(g.no)}">分镜 ${esc(g.no)}</a>`).join('')).join('');

      const css = `body{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f7f8fa;color:#1f2937;margin:0;padding:24px}h1{margin:0 0 8px;font-size:22px}h2{font-size:16px;border-bottom:1px solid #e5e7eb;padding-bottom:8px;margin-top:28px}h3{font-size:15px;margin:22px 0 10px}h4{font-size:13px;color:#374151;margin:10px 0}small{color:#6b7280;font-weight:400}.wrap{display:flex;gap:24px;align-items:flex-start}.side{position:sticky;top:16px;width:200px;flex:0 0 200px;background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:12px;max-height:calc(100vh - 32px);overflow:auto}.side strong{display:block;margin:10px 0 6px}.side a{display:block;color:#2563eb;text-decoration:none;font-size:13px;padding:4px 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.side a.sub{padding-left:12px}.side a:hover{text-decoration:underline}main{flex:1;min-width:0}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:12px}figure{margin:0;background:#fff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;box-shadow:0 1px 2px rgba(0,0,0,.04)}figure .thumb{position:relative;height:220px;background:#f3f4f6}figure .thumb img{width:100%;height:220px;object-fit:contain;background:#f3f4f6;cursor:zoom-in;opacity:0;transition:opacity .15s}figure .thumb.loaded img{opacity:1}figure .thumb-loading{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:#6b7280;font-size:12px;background:#f3f4f6;pointer-events:none}figure .thumb.loaded .thumb-loading{display:none}figure .thumb.failed .thumb-loading{color:#b91c1c}.spinner{width:24px;height:24px;border:3px solid #dbeafe;border-top-color:#2563eb;border-radius:50%;animation:myreels-spin .8s linear infinite}@keyframes myreels-spin{to{transform:rotate(360deg)}}figcaption{padding:8px;font-size:12px;color:#4b5563}.shot-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px;align-items:start}.shot-grid>.shot-group{min-width:0}.shot-group h3{margin:0 0 8px;font-size:13px;border:0;padding:0}.shot-group .shot+.shot{margin-top:10px}.shot-grid .shot{min-width:0}.shot-grid .shot video{max-height:60vh}.shot-media{position:relative}.shot-video{width:100%;max-height:60vh;background:#000;border-radius:8px}.shot-play{display:block;position:relative;border-radius:8px;overflow:hidden;background:#000;text-decoration:none;cursor:pointer}.shot-play img{display:block;width:100%;max-height:60vh;object-fit:contain;background:#000}.shot-play-noposter{min-height:120px}.shot-playbadge{position:absolute;right:8px;bottom:8px;padding:4px 9px;border-radius:999px;background:rgba(15,23,42,.78);color:#fff;font-size:12px;line-height:1.4}.open-status{display:block;font-size:11px;color:#047857;margin-top:4px}html.panel-mode .shot-play{display:none}html.panel-mode .shot-video{display:block}html:not(.panel-mode) .shot-video{display:none}.shot{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:12px}.shot video{width:100%;max-height:70vh;background:#000;border-radius:8px}pre{white-space:pre-wrap;font-size:11px;color:#6b7280;max-height:240px;overflow:auto;background:#f9fafb;padding:8px;border-radius:6px}.empty{color:#9ca3af}.lightbox{display:none;position:fixed;inset:0;background:rgba(17,24,39,.85);z-index:9999;align-items:center;justify-content:center;padding:24px}.lightbox img{max-width:96vw;max-height:92vh;object-fit:contain;background:#fff;border-radius:6px;opacity:0;transition:opacity .15s}.lightbox.loaded img{opacity:1}.lightbox-loading{position:absolute;display:flex;flex-direction:column;align-items:center;gap:10px;color:#e5e7eb;font-size:13px;z-index:1}.lightbox.loaded .lightbox-loading{display:none}.topbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:16px;flex-wrap:wrap;padding:4px 0 12px;margin:0 0 16px;background:rgba(247,248,250,.96);border-bottom:1px solid #e5e7eb}.tabs{display:flex;gap:6px}.tabs a{padding:6px 15px;border-radius:999px;color:#4b5563;text-decoration:none;font-size:13px;background:#fff;border:1px solid #e5e7eb}.tabs a.active{background:#2563eb;border-color:#2563eb;color:#fff}.sub{font-size:12px;color:#6b7280}`;
      const episodeNos = [...new Set(runs.map((r) => Number(r.episodeNo)).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
      const episodeRange = episodeNos.length
        ? (episodeNos[0] === episodeNos[episodeNos.length - 1]
          ? `第${episodeNos[0]}集`
          : `第${episodeNos[0]}–${episodeNos[episodeNos.length - 1]}集 / 共${episodeNos.length}集`)
        : '';
      const projectLabel = String(state?.projectTitle || state?.projectId || '');
      const projectInfo = [projectLabel, episodeRange].filter(Boolean).join(' · ');
      const topbar = (active) => `<div class="topbar"><nav class="tabs"><a class="${active === 'assets' ? 'active' : ''}" href="assets.html">资产</a><a class="${active === 'shots' ? 'active' : ''}" href="shots.html">分镜</a></nav><div class="sub">${esc(projectInfo)}</div></div>`;
      const assetsFileName = assetFilterOn ? `asset-${assetSlug}.html` : 'assets.html';
      const shotsFileName = shotNoFilter > 0 ? `shot-${shotNoFilter}.html` : 'shots.html';
      const assetsPath = join(outDir, assetsFileName);
      const shotsPath = join(outDir, shotsFileName);
      const lightboxScript = `<script>document.querySelectorAll('a[href^="#"]').forEach(function(a){a.addEventListener('click',function(e){var id=decodeURIComponent(this.getAttribute('href').slice(1));var el=document.getElementById(id);if(el){e.preventDefault();el.scrollIntoView({block:'start'});}});});document.querySelectorAll('figure .thumb img').forEach(function(img){var zoom=img.closest('details.zoom');if(zoom&&!zoom.classList.contains('single'))return;var thumb=img.closest('.thumb');var label=thumb&&thumb.querySelector('.thumb-loading span:last-child');var loaded=function(){if(thumb){thumb.classList.add('loaded');thumb.classList.remove('failed');}};var failed=function(){if(thumb){thumb.classList.add('failed');thumb.classList.remove('loaded');if(label)label.textContent='图片加载失败';}};if(img.complete){if(img.naturalWidth)loaded();else failed();}img.addEventListener('load',loaded);img.addEventListener('error',failed);img.addEventListener('click',function(e){if(zoom&&/^(?:https?:|\\/)/i.test(img.dataset.full||''))e.preventDefault();var box=document.getElementById('lightbox');var full=document.getElementById('lightbox-img');var loading=document.getElementById('lightbox-loading');if(!box||!full)return;box.classList.remove('loaded');loading.innerHTML='<span class="spinner"></span><span>正在加载原图…</span>';full.onload=function(){box.classList.add('loaded');};full.onerror=function(){if(img.src&&img.src.indexOf('data:')===0&&full.src!==img.src){full.src=img.src;return;}loading.innerHTML='<span>原图加载失败</span>';};full.src=img.dataset.full||img.src;box.style.display='flex';if(full.complete&&full.naturalWidth)box.classList.add('loaded');});});document.getElementById('lightbox').addEventListener('click',function(){this.style.display='none';});</script>`;
      // 单资产/单分镜页只显示对应标签（另一侧没有内容）
      const filteredTabLabel = assetFilterOn
        ? (assetNameFilter || variantNameFilter || '')
        : (shotNoFilter > 0 ? `分镜 ${shotNoFilter}` : '');
      const tabs = filteredPreview
        ? `<div class="topbar"><nav class="tabs"><a class="active">${esc(filteredTabLabel)}</a></nav><div class="sub">${esc(projectInfo)}</div></div>`
        : `<div class="topbar"><nav class="tabs"><a href="#assets" data-tab="assets" class="active">资产</a><a href="#shots" data-tab="shots">分镜</a><a href="#final" data-tab="final">成片</a></nav><div class="sub">${esc(projectInfo)}</div></div>`;
      const filmScript = `<script>(()=>{const proto=location.protocol;if(proto!=='file:'&&proto!=='about:'&&proto!=='data:')document.querySelectorAll('.filmDocHint,.shotDocHint').forEach(el=>el.remove());const blobBase=proto==='blob:'?location.href.slice(5).replace(/\\/[^/]*$/,''):'';const canFrame=/^(?:https?|dsh-app):\\/\\//.test(blobBase);const statusOf=(a)=>{const card=a.closest('.film');if(card){let st=card.querySelector('.fopenstatus');if(!st){st=document.createElement('div');st.className='fopenstatus';card.appendChild(st);}return st;}let st=a.parentNode?a.parentNode.querySelector('.open-status'):null;if(!st&&a.parentNode){st=document.createElement('span');st.className='open-status';a.parentNode.appendChild(st);}return st;};const say=(st,msg,clear)=>{if(!st)return;st.textContent=msg;if(clear)setTimeout(()=>{if(st.textContent===msg)st.textContent='';},2500);};let seq=0;const pending={};window.addEventListener('message',(ev)=>{const d=ev.data;if(!d||d.type!=='myreels-open-media')return;const h=pending[String(d.rid||'')];if(!h)return;delete pending[String(d.rid)];clearTimeout(h.timer);try{h.frame.remove();}catch(err){}say(h.st,d.ok?'已调用本地播放器':(d.message||'打开失败'),Boolean(d.ok));});document.querySelectorAll('a[data-open-run],a[data-open-shot]').forEach((a)=>{a.addEventListener('click',(e)=>{e.preventDefault();const href=a.getAttribute('href')||'';const st=statusOf(a);if(!href){say(st,'缺少视频地址');return;}if(proto==='blob:'){if(!canFrame){say(st,'当前预览不能调用本地播放器，请用【资产预览】面板播放');return;}const shot=href.indexOf('shotNo=')>=0;if(Object.keys(pending).some((k)=>pending[k].st===st))return;say(st,shot?'正在准备视频（首次播放需要先下载）…':'正在调用本地播放器…');const rid='om'+(++seq)+Date.now().toString(36);const frame=document.createElement('iframe');frame.style.display='none';frame.src=blobBase+href+(href.indexOf('?')>=0?'&':'?')+'rid='+encodeURIComponent(rid);const giveUp=()=>{if(!pending[rid])return;clearTimeout(pending[rid].timer);delete pending[rid];try{frame.remove();}catch(err){}say(st,shot?'没有收到播放结果；若播放器没有弹出，请稍后再点一次，或用【资产预览】面板播放':'已请求调用本地播放器；若没有弹出，请直接用播放器打开卡片里的文件');};pending[rid]={st:st,frame:frame,timer:setTimeout(giveUp,shot?300000:5000)};frame.onload=()=>setTimeout(giveUp,1500);document.body.appendChild(frame);return;}if(proto==='file:'||proto==='about:'||proto==='data:'||!window.fetch){say(st,'直接打开本地文件时不能调用本地播放器，请用【资产预览】面板播放');return;}if(st)st.textContent='正在调用本地播放器…';fetch(href,{method:'POST',headers:{Accept:'application/json'},credentials:'same-origin'}).then(async(r)=>{const j=await r.json().catch(()=>null);if(!r.ok||!j||!j.ok){say(st,(j&&j.error)||('打开失败：HTTP '+r.status));return;}say(st,'已调用本地播放器',true);}).catch(()=>{window.location.href=a.href;});});});})();</script>`;
      const panelScript = `<script>(()=>{if(!/^(?:blob|file|about|data):$/.test(location.protocol))document.querySelectorAll('.zhint').forEach(el=>el.remove());const tabs=[...document.querySelectorAll('[data-tab]')];const eagerThumbs=()=>{document.querySelectorAll('#panel-assets .thumb img').forEach(img=>{if(!img.complete)img.loading='eager';});};const show=(name)=>{tabs.forEach(t=>t.classList.toggle('active',t.dataset.tab===name));document.querySelectorAll('[id^="panel-"]').forEach(el=>{el.hidden=el.id!==('panel-'+name);});if(history.replaceState)history.replaceState(null,'','#'+name);eagerThumbs();};tabs.forEach(t=>t.addEventListener('click',e=>{e.preventDefault();show(t.dataset.tab)}));eagerThumbs();const init=location.hash==='#shots'?'shots':location.hash==='#final'?'final':'${shotNoFilter > 0 ? 'shots' : 'assets'}';show(init)})();</script>`;
      // 成片只显示原视频首帧；点击由本地默认播放器打开原文件，不把视频内嵌进 HTML。
      const filmPoster = (row, index) => {
        if (filteredPreview) return ''; // 单资产/单分镜页没有成片面板，不抽帧
        try {
          const stamp = safe(`film-${index}-${row.episodeNo || 'x'}-${row.file.split(/[\\/]/).pop()}`);
          const tmp = join(mediaDir, `${stamp}.jpg`);
          runFfmpeg(['-hide_banner', '-loglevel', 'error', '-y', '-i', row.file, '-frames:v', '1', '-vf', 'scale=480:-1', '-q:v', '5', tmp], 60000);
          const buf = readFileSync(tmp);
          return buf.length ? `data:image/jpeg;base64,${buf.toString('base64')}` : '';
        } catch {
          return '';
        }
      };
      const filmCards = filteredPreview ? '' : finalFilms.map((row, index) => {
    const baseLabel = row.episodeNo ? `第 ${row.episodeNo} 集` : '成片';
    const label = row.noSubtitle ? baseLabel : `${baseLabel} · 带字幕`;
        const mb = (row.size / 1024 / 1024).toFixed(1);
        const when = row.mtime instanceof Date && Number.isFinite(row.mtime.getTime()) ? row.mtime.toLocaleString('zh-CN') : '';
        let duration = '';
        try {
          const sec = probeDurationSec(row.file);
          if (Number.isFinite(sec) && sec > 0) { const total = Math.round(sec); duration = `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`; }
        } catch {
          /* 探不到时长就留空 */
        }
        const openHref = `/plugins/myreels-studio/open-media?runId=${encodeURIComponent(runId)}&file=${encodeURIComponent(row.file)}&${previewRootQuery(runId, runsRoot())}`;
        const linkAttrs = `href="${esc(openHref)}" data-open-run="${esc(runId)}"`;
        const poster = filmPoster(row, index);
        const posterHtml = `<a class="fposter" ${linkAttrs} aria-label="播放">${poster ? `<img class="fcover" alt="" src="${poster}">` : '<div class="fcover fnone">无法生成首帧封面</div>'}<span class="fplaybadge">播放</span></a>`;
        const media = posterHtml;
        return `<div class="film"><div class="fmeta"><strong>${esc(label)}</strong><span>${esc([duration, `${mb} MB`, when].filter(Boolean).join(' · '))}</span></div>${media}<div class="fpath">${esc(row.file)}</div></div>`;
      }).join('');
      const filmScopeNotice = filteredPreview ? '' : '<div class="film-scope-note" role="note"><strong>【成片】页只显示 MyReels 本地生成的成片，不显示剪辑后的文件</strong>；剪映等剪辑软件导出的文件不会自动同步到这里，请到其保存目录查看。</div>';
      const filmDocHint = filteredPreview ? '' : '<div class="zhint filmDocHint">文档预览里点击“播放”不会调用本地播放器；请点击左栏【MyReels Studio】→ 找到项目 → 点击右侧【资产预览】，在「成片」页播放。</div>';
      const finalHtml = filteredPreview ? '' : finalFilms.length
        ? `<div class="films">${filmCards}</div><div class="fnote">成片显示原视频首帧；点击播放由本地默认播放器打开原画质文件，文件路径见各卡片。</div>`
        : `<div class="empty">还没有成片文件。出片用 myreels_finish(final=true)，成片目录：${esc(filmDir)}</div>`;
      const zoomCss = 'html.panel-mode .vbanner{display:none!important}.vbanner{margin:0 0 12px;padding:10px 12px;border:1px solid #f59e0b;background:#fffbeb;border-radius:8px;font-size:13px;line-height:1.65;color:#92400e}.vbanner strong{font-size:14px}.zhint{margin:0 0 10px;padding:8px 10px;border:1px solid #fde68a;background:#fffbeb;border-radius:8px;font-size:12px;line-height:1.5;color:#92400e}figure details.zoom>summary.thumb{list-style:none;cursor:zoom-in}figure details.zoom>summary.thumb::-webkit-details-marker{display:none}figure details.zoom>summary.thumb img{opacity:1;cursor:zoom-in}figure details.zoom .zoom-full{display:none}figure details.zoom[open]>summary.thumb{height:auto;background:transparent}figure details.zoom[open]>summary.thumb>img{height:220px}.cands details.zoom>summary.thumb{height:auto}figure details.zoom[open] .zoom-full{display:flex;position:fixed;inset:0;z-index:9999;background:rgba(15,23,42,.94);padding:24px;align-items:center;justify-content:center;cursor:zoom-out}figure details.zoom[open] .zoom-full img{max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;background:#fff;cursor:zoom-out;opacity:1}figure details.zoom.single[open]{position:static}figure details.zoom.single[open]>summary.thumb{height:0;overflow:visible;background:transparent}figure details.zoom.single[open]>summary.thumb>img{position:fixed;inset:0;z-index:9999;width:100vw;height:100vh;max-width:none;object-fit:contain;background:rgba(15,23,42,.94);padding:24px;box-sizing:border-box;cursor:zoom-out;opacity:1}.cands details.zoom.single[open]>summary.thumb>img{width:100vw;height:100vh;object-fit:contain}';
const candCss = '.cands{margin:8px 0 4px}.cands summary{cursor:pointer;font-size:12px;color:#6b7280}.cands .cgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:8px;margin-top:8px}.cands figure{margin:0}.cands .thumb{aspect-ratio:1/1}.cands figcaption{font-size:11px;color:#6b7280;margin-top:4px}.cands small{color:#9ca3af}';
      const filmCss = '.films{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:14px}.film{display:flex;flex-direction:column;min-width:0;background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:10px}.film .fposter{display:block;position:relative;text-decoration:none;border-radius:8px;overflow:hidden}.film .fcover{display:block;width:100%;border-radius:8px;background:#000;aspect-ratio:9/16;object-fit:contain}.film .fcover.fnone{display:flex;align-items:center;justify-content:center;color:#9ca3af;font-size:12px;border:1px dashed #e5e7eb;background:#fff}.film .fplaybadge{position:absolute;right:8px;bottom:8px;padding:4px 9px;border-radius:999px;background:rgba(15,23,42,.78);color:#fff;font-size:12px;line-height:1.4}.film .fopenstatus{font-size:11px;color:#047857;margin-top:6px}.film .fopenstatus:empty{display:none}.film .fmeta{display:flex;flex-direction:column;gap:2px;font-size:12px;color:#6b7280;margin-bottom:8px}.film .fmeta strong{font-size:13px;color:#111827}.film .fpath{font-size:11px;color:#9ca3af;word-break:break-all;margin-top:6px}.fnote{font-size:11px;color:#6b7280;margin-top:10px}.film-scope-note{margin:0 0 14px;padding:12px 14px;border:2px solid #f59e0b;background:#fffbeb;border-radius:8px;font-size:13px;line-height:1.7;color:#92400e}.film-scope-note strong{font-size:14px;color:#b45309}';

      const combined = `<!doctype html><meta charset="utf-8"><meta name="myreels-preview-version" content="24"><title>资产预览</title><style>${css}.panel[hidden]{display:none}</style><style>.voices{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px}.voice{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:10px}.voice.unbound{border-color:#f59e0b;background:#fffbeb}.voice .vname{font-size:13px;font-weight:600}.voice .vmeta{font-size:12px;color:#6b7280;margin:6px 0}.voice audio{width:100%;height:34px}.voice .vtext{font-size:12px;color:#374151;line-height:1.6}.voice .cands{margin-top:8px;border-top:1px dashed #e5e7eb;padding-top:8px}.voice .chint{font-size:11px;color:#92400e;margin-bottom:6px}.voice .cand{margin:8px 0}.voice .ctitle{font-size:12px;font-weight:600;color:#111827}.voice .creason{font-size:11px;color:#6b7280;margin:2px 0 4px}.voice .candact{margin-top:4px}.voice .vbtn{margin-top:6px;padding:4px 10px;border:1px solid #2563eb;border-radius:6px;background:#eff6ff;color:#1d4ed8;font-size:12px;cursor:pointer}.voice .vbtn:hover{background:#dbeafe}.voice .vbtn[disabled]{opacity:.6;cursor:wait}.voice .vbtn.danger{border-color:#dc2626;background:#fef2f2;color:#b91c1c}.voice .vbtn.danger:hover{background:#fee2e2}.voice .vbtn.file{display:inline-block;position:relative;overflow:hidden}.voice .vbtn.file input[type=file]{position:absolute;right:0;bottom:0;width:100%;height:100%;opacity:0;cursor:pointer}.voice .vup{margin-top:6px;display:flex;align-items:center;gap:8px}.voice .vupmsg{font-size:11px;color:#6b7280}.voice .vnote{display:none;margin:0 0 10px;padding:8px 12px;border-radius:8px;background:#eff6ff;border:1px solid #bfdbfe;color:#1e40af;font-size:12px;white-space:pre-wrap}.voice .vwarn{margin:6px 0;padding:6px 8px;border-radius:6px;background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;font-size:11px;line-height:1.5}${candCss}${filmCss}${zoomCss}</style>${tabs}<div id="panel-assets" class="panel">${staticHint}<div class="wrap"><aside class="side"><strong>资产列表</strong>${voiceNav}${assetNav || '<span class="empty">暂无</span>'}</aside><main><div id="voice-live" data-run="${esc(runId)}">${voiceHtml}</div>${assetHtml}</main></div></div><div id="panel-shots" class="panel" hidden><div class="wrap"><aside class="side"><strong>分镜列表</strong>${shotNav || '<span class="empty">暂无</span>'}</aside><main>${shotHint}${shotHtml}</main></div></div><div id="panel-final" class="panel" hidden><div style="padding:0 4px">${filmScopeNotice}${filmDocHint}${finalHtml}</div></div><div id="lightbox" class="lightbox"><div id="lightbox-loading" class="lightbox-loading"><span class="spinner"></span><span>正在加载原图…</span></div><img id="lightbox-img" alt=""></div><div style="padding:10px 18px;color:#9ca3af;font-size:11px">预览生成于 ${esc(new Date().toLocaleString('zh-CN'))} · 音色面板 v4（生成音色 / 上传自定义音色 / 绑定 / 解绑）</div>${panelScript}${lightboxScript}${voiceScript}${filmScript}`;
      if (filteredPreview) {
        // 单资产/单分镜只写自己的文件，不动整套预览
        writeFileSync(shotNoFilter > 0 ? shotsPath : assetsPath, combined);
      } else {
        writeFileSync(assetsPath, combined);
        writeFileSync(shotsPath, '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=assets.html#shots">');
      }
      if (cacheable) {
        const cachedAt = new Date().toISOString();
        const payload = JSON.stringify({
          schema: PREVIEW_DATA_SCHEMA,
          at: cachedAt,
          assetsAt: wantAssets ? cachedAt : String(cached?.assetsAt || cached?.at || cachedAt),
          shotsAt: wantShots ? cachedAt : String(cached?.shotsAt || cached?.at || cachedAt),
          runId,
          assetCards,
          // 内嵌音频体积大，不进 preview-data.json（单独缓存在 voice-embed-cache.json），每次构建时按需挂回 audioDataUrl
          voiceCards: voiceCards.map(({ audioDataUrl, ...rest }) => rest),
          shotCards,
        });
        // 本机缩略图是 data: URL，可能把缓存撑到几十 MB；过大就丢弃缓存，下次退回全量重建。
        if (payload.length <= PREVIEW_CACHE_MAX_BYTES) writeFileSync(cacheFile, payload, 'utf8');
        else rmSync(cacheFile, { force: true });
      }
      rmSync(join(outDir, 'index.html'), { force: true });

      const entryPath = filteredPreview ? (shotNoFilter > 0 ? shotsPath : assetsPath) : (scope === 'shots' ? shotsPath : assetsPath);
      return compactNulls({
        ok: blockers.length === 0,
        runId,
        previewPath: entryPath,
        assetsPath: !shotNoFilter && (assetFilterOn || scope === 'all' || scope === 'assets') ? assetsPath : '',
        shotsPath: shotNoFilter > 0 || scope === 'all' || scope === 'shots' ? shotsPath : '',
        // 只交付本地文件路径：不再返回任何 URL，避免被拼成 http://127.0.0.1:<端口>
        previewFilePath: entryPath,
        assets: assetCards.length,
        shots: shotCards.length,
        blockers,
      });
}
