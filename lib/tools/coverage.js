import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolveEpisodeId, fetchVariantsByAsset } from '../story/client.js';
import { DEFAULT_API, configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { variantHasImage } from '../story/image-state.js';
import { parseReferenceTags } from '../story/reference-tags.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_coverage',
    description: '分析结果覆盖检查（免费）：资产是否都有图、哪些变体没被分镜引用、哪些分镜没有参考；只报事实，是否补资产由 Agent 判断。',
    parameters: {
      runId: { type: 'string', description: 'run_start 返回的 runId' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          assets: { type: 'number' },
          variants: { type: 'number' },
          assetsWithoutImage: { type: 'number' },
          variantsWithoutImage: { type: 'number' },
          unusedVariants: { type: 'array', items: { type: 'string' } },
          shotsWithoutRefs: { type: 'array', items: { type: 'number' } },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [
          `coverage ${value.runId}: 资产 ${value.assets} / 变体 ${value.variants}（无图 ${value.variantsWithoutImage}）`,
        ];
        if (value.assetsWithoutImage) lines.push(`- 有 ${value.assetsWithoutImage} 个资产完全没有图`);
        if (value.unusedVariants.length) lines.push(`- 未被分镜引用: ${value.unusedVariants.join('、')}`);
        if (value.shotsWithoutRefs.length) lines.push(`- 没有参考图的分镜: ${value.shotsWithoutRefs.join('、')}`);
        lines.push('  → 是否漏资产由 Agent 读剧本判断；缺图可用 asset_add / assetfix 补');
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
      let assets = [];
      const variantsByAsset = new Map();
      let shots = [];
      if (state && token) {
        const episodeKey = await resolveEpisodeId(base, token, state);
        const [res, sres] = await Promise.all([
          httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token }),
          httpJsonPaged(`${base}/api/v1/story-episodes/${episodeKey}/shots`, { token }),
        ]);
        assets = res.json?.data?.items || [];
        for (const [assetId, variants] of await fetchVariantsByAsset(base, token, assets, { concurrency: 8 })) {
          variantsByAsset.set(assetId, variants);
        }
        shots = sres.json?.data?.items || [];
      }
      // 候选（抽卡/旧图快照）不是在用变体，统计与「未被引用」都排除，避免把历史图当噪声报出来。
      const all = [...variantsByAsset.values()].flat().filter((v) => !['asset_candidate', 'variant_candidate'].includes(String(v.variantType || '')));
      const withoutImage = all.filter((v) => !v.imageUrl);
      const allPrompt = shots.map((s) => String(s.prompt || '')).join('\n');
      const unused = all
        .filter((v) => v.name && !allPrompt.includes(String(v.name)))
        .map((v) => String(v.name))
        .slice(0, 20);
      const shotsWithoutRefs = shots.filter((s) => parseReferenceTags(s.prompt || '').length === 0).map((s) => Number(s.shotNo));
      return compactNulls({
        ok: blockers.length === 0,
        runId,
        assets: assets.length,
        variants: all.length,
        assetsWithoutImage: assets.filter((a) => !(variantsByAsset.get(a.id) || []).some((v) => v.imageUrl)).length,
        variantsWithoutImage: withoutImage.length,
        unusedVariants: unused,
        shotsWithoutRefs,
        blockers,
      });
    },
  });
}
