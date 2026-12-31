import { mkdirSync, writeFileSync } from 'node:fs';
import { resolveEpisodeId, fetchVariantsByAsset } from '../story/client.js';
import { join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, fetchBinary, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { inspectVariant, hasBlockingIssues } from '../story/assetqc.js';
import { layoutOfState, runsRoot } from '../storage/layout.js';
import { probeImage, timeWords, layoutWords } from '../story/image-facts.js';
import { isVariantReferenced } from '../story/templates.js';
import { mapConcurrent } from '../core/util.js';
import { assetCheckCacheDir, createSingleFlight, isTextResponse, readCacheFile, writeCacheFile, pruneMediaCache } from '../story/preview-media-cache.js';

const safe = (value) => String(value || 'x').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
const imageSingleFlight = createSingleFlight();

export default function createTool(config) {
  return defineTool({
    name: 'myreels_assetcheck',
    description: '资产一致性检查（免费）：把每个变体的图/提示词/关键信息整理成检查包，角色优先；供视觉模型逐张判定。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
      assetType: { type: 'string', description: '只看某类资产（character/scene/item/creature，可空=全部）' },
      limit: { type: 'number', description: '最多检查多少个变体（默认 30）' },
      downloadImages: { type: 'boolean', description: '是否把图下载到本地供视觉读取（默认 true）' },
      concurrency: { type: 'number', description: '图片下载/检查包整理并发数（默认 4，范围 1–8）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          variants: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                assetType: { type: 'string' },
                assetName: { type: 'string' },
                variantName: { type: 'string' },
                variantId: { type: 'string' },
                prompt: { type: 'string' },
                imagePath: { type: 'string' },
                imageWidth: { type: 'number' },
                imageHeight: { type: 'number' },
                aspect: { type: 'string' },
                meanLuminance: { type: 'number' },
                timeWords: { type: 'array', items: { type: 'string' } },
                layoutWords: { type: 'array', items: { type: 'string' } },
                referencedByShots: { type: 'boolean' },
                duplicateName: { type: 'boolean' },
                confirmed: { type: 'boolean' },
                issues: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      code: { type: 'string' },
                      level: { type: 'string' },
                      message: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const characters = value.variants.filter((v) => v.assetType === 'character');
        const others = value.variants.filter((v) => v.assetType !== 'character');
        const lines = [`assetcheck ${value.runId}: ${value.variants.length} 个变体（角色 ${characters.length}，优先）`];
        if (characters.length) {
          lines.push('角色（重点检查）：');
          for (const v of characters) {
            const tag = v.confirmed ? '已确认' : '未确认';
            const facts = [
              v.aspect ? `比例 ${v.aspect}` : '',
              v.meanLuminance !== null && v.meanLuminance !== undefined ? `亮度 ${v.meanLuminance}` : '',
              v.timeWords?.length ? `时间词 ${v.timeWords.join('/')}` : '',
              v.layoutWords?.length ? `布局 ${v.layoutWords.join('/')}` : '',
              v.referencedByShots ? '被分镜引用' : '未被分镜引用',
              v.duplicateName ? '重名变体' : '',
            ].filter(Boolean).join('，');
            lines.push(`  · ${v.assetName} / ${v.variantName}（${tag}）${facts ? `[${facts}]` : ''}${v.imagePath ? ` → ${v.imagePath}` : ''}`);
            for (const issue of v.issues) lines.push(`      - ${issue.level}: ${issue.message}`);
          }
        }
        if (others.length) lines.push(`其他资产：${others.map((v) => `${v.assetType}:${v.assetName}/${v.variantName}`).join('；')}`);
        for (const b of value.blockers || []) lines.push(`  · ${b}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const runId = String(args?.runId || '');
      const blockers = [];
      const state = readRunState(runId);
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      const token = await loginToken(base, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
      const limit = Math.max(1, Number(args?.limit || 30));
      const onlyType = String(args?.assetType || '');
      const download = args?.downloadImages !== false;
      const dir = layoutOfState(state)?.assetsDir || join(runsRoot(), '.checks', runId);
      // 项目级原图缓存：重复检查、换一集检查都不再重拉原图；本集 assets 目录仍始终以平台原图覆盖写出。
      const sharedDir = assetCheckCacheDir(runsRoot(), state?.projectId);
      const variants = [];

      if (state && token && !blockers.length) {
        const episodeKey = await resolveEpisodeId(base, token, state);
        const [assetsRes, shotsRes] = await Promise.all([
          httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token }),
          httpJsonPaged(`${base}/api/v1/story-episodes/${episodeKey}/shots`, { token }),
        ]);
        const assets = assetsRes.json?.data?.items || [];
        const episodeShots = shotsRes.json?.data?.items || [];
        // 变体列表只拉一次（有界并发），两个循环复用，避免同一批资产被串行请求两遍。
        const variantsByAsset = await fetchVariantsByAsset(base, token, assets, { concurrency: 8 });
        const nameCount = new Map();
        for (const asset of assets) {
          for (const variant of variantsByAsset.get(asset.id) || []) {
            const key = `${asset.id}\u0000${String(variant.name || '')}`;
            nameCount.set(key, (nameCount.get(key) || 0) + 1);
          }
        }
      const targets = [];
      // 未指定 assetType 时角色优先，其次场景，再其它；仍受 limit 上限约束，不做全量视觉检测。
      const assetRank = (asset) => {
        const type = String(asset.assetType || '').toLowerCase();
        if (type === 'character') return 0;
        if (type === 'scene') return 1;
        return 2;
      };
      const orderedAssets = [...assets].sort((a, b) => assetRank(a) - assetRank(b));
      for (const asset of orderedAssets) {
        if (onlyType && asset.assetType !== onlyType) continue;
        if (targets.length >= limit) break;
        for (const variant of variantsByAsset.get(asset.id) || []) {
          if (targets.length >= limit) break;
          targets.push({ asset, variant });
        }
      }
      // 变体元数据与图片下载/检查包整理均有界并行，避免资产多时串行等待。
      const concurrency = Math.max(1, Math.min(8, Number(args?.concurrency) || 4));
      const collected = await mapConcurrent(targets, concurrency, async ({ asset, variant }) => {
        const issues = inspectVariant(asset, variant);
        let imagePath = '';
        if (download && variant.userFileId) {
          const sharedPath = join(sharedDir, `${safe(variant.userFileId)}.png`);
          const image = await imageSingleFlight(sharedPath, async () => {
            const cached = readCacheFile(sharedPath);
            if (cached) return cached;
            const dl = await httpJson(`${base}/api/v1/user-files/download/${variant.userFileId}`, { token });
            const url = typeof dl.json?.data === 'string' ? dl.json.data : '';
            const buf = url ? await fetchBinary(url) : null;
            if (buf?.length && !isTextResponse(buf)) writeCacheFile(sharedPath, buf);
            return buf;
          });
          if (image) {
            mkdirSync(dir, { recursive: true });
            // 同名变体并行下载时追加 variantId 片段，避免写到同一个文件互相覆盖。
            const sameName = (nameCount.get(`${asset.id}\u0000${String(variant.name || '')}`) || 0) > 1;
            const suffix = sameName && variant.id ? `-${String(variant.id).slice(0, 8)}` : '';
            imagePath = join(dir, `${safe(asset.name)}-${safe(variant.name)}${suffix}.png`);
            writeFileSync(imagePath, image);
          }
        }
        const facts = imagePath ? probeImage(imagePath) : { imageWidth: 0, imageHeight: 0, aspect: '', meanLuminance: 0 };
        const text = `${variant.name || ''} ${asset.name || ''} ${variant.prompt || ''} ${variant.description || ''}`;
        return {
              assetType: String(asset.assetType || ''),
              assetName: String(asset.name || ''),
              variantName: String(variant.name || ''),
              variantId: String(variant.id || ''),
              prompt: String(variant.prompt || variant.description || ''),
              imagePath,
              imageWidth: facts.imageWidth,
              imageHeight: facts.imageHeight,
              aspect: facts.aspect,
              meanLuminance: facts.meanLuminance,
              timeWords: timeWords(text),
              layoutWords: layoutWords(text),
              referencedByShots: isVariantReferenced(episodeShots, variant.name),
              duplicateName: (nameCount.get(`${asset.id}\u0000${String(variant.name || '')}`) || 0) > 1,
              confirmed: variant.metadata?.confirmed === true,
              issues,
        };
      });
      variants.push(...collected);
      }

      variants.sort((a, b) => (a.assetType === 'character' ? 0 : 1) - (b.assetType === 'character' ? 0 : 1));
      pruneMediaCache(sharedDir);
      const blocking = variants.filter((v) => hasBlockingIssues(v.issues)).length;
      return compactNulls({ ok: blockers.length === 0 && blocking === 0, runId, variants, blockers });
    },
  });
}
