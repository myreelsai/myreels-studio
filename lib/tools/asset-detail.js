import { defineTool } from '@deepseek-ai/dsh-tools';
import { resolveEpisodeId } from '../story/client.js';
import { configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, writeRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { assetMayContain, matchVariant, filterDetailVariants, isCandidateVariant, candidateSnapshotsFor } from '../story/asset-select.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_asset_detail',
    description:
      '查看/更新指定资产的完整信息（免费，不生成）：按 assetName（或 variantId / variantName）取单个变体的完整提示词、负向提示词、描述、参考图、元数据与分镜引用；带 prompt/negativePrompt/description 参数时直接写回平台（改词不重新生成，重生成用 myreels_assetfix）。该变体 prompt 为空、文本存在 description 时会自动写 description；prompt 传空字符串表示清空。默认只读：只有用户明确要求优化、或审查发现与剧本/资产硬冲突时才写回，并说明理由。',
    parameters: {
      runId: { type: 'string', description: 'run_start / project_open 返回的 runId' },
      assetName: { type: 'string', description: '资产名（精确或包含匹配，可空；为空时长按 variantId/variantName 定位）' },
      variantName: { type: 'string', description: '变体名（可空；不传且给了 assetName 时返回该资产全部变体）' },
      variantId: { type: 'string', description: '变体 id（优先于名字）' },
      includeShots: { type: 'boolean', description: '是否查分镜引用（默认 true；关闭更快）' },
      includeCandidates: { type: 'boolean', description: '是否包含历史候选快照（抽卡候选/旧图快照；默认 false，只看当前在用的变体）' },
      prompt: { type: 'string', description: '要写入的提示词（可空=只读）' },
      promptMode: { type: 'string', description: 'prompt 写入方式：replace（默认）/ append' },
      negativePrompt: { type: 'string', description: '要写入的负向提示词（可空=不改）' },
      description: { type: 'string', description: '要写入的描述（可空=不改）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          updated: { type: 'boolean' },
          asset: {
            type: 'object',
            additionalProperties: false,
            properties: {
              assetId: { type: 'string' },
              assetName: { type: 'string' },
              assetType: { type: 'string' },
              assetDescription: { type: 'string' },
              referenceImageUrl: { type: 'string' },
            },
          },
          variants: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                variantId: { type: 'string' },
                variantName: { type: 'string' },
                variantType: { type: 'string' },
                prompt: { type: 'string' },
                negativePrompt: { type: 'string' },
                description: { type: 'string' },
                imageUrl: { type: 'string' },
                thumbnailUrl: { type: 'string' },
                userFileId: { type: 'number' },
                confirmed: { type: 'boolean' },
                isCandidate: { type: 'boolean' },
                shotRefs: { type: 'array', items: { type: 'number' } },
              },
            },
          },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const lines = [`asset_detail ${value.runId}${value.updated ? '（已写回；资产提示词确认已失效，生成前需重新审查）' : ''}`];
        if (value.asset?.assetName) {
          lines.push(`- 资产: ${value.asset.assetType || ''} / ${value.asset.assetName}${value.asset.assetDescription ? `：${String(value.asset.assetDescription).slice(0, 120)}` : ''}`);
          if (value.asset.referenceImageUrl) lines.push(`- 主图: ${value.asset.referenceImageUrl}`);
        }
        for (const v of value.variants || []) {
          lines.push('');
          lines.push(`· ${v.variantName || '(默认)'}（${v.variantId}）${v.isCandidate ? ' [候选快照]' : ''}${v.confirmed ? ' [已确认]' : ''}${v.shotRefs?.length ? ` 分镜${v.shotRefs.join('/')}` : ''}`);
          if (v.imageUrl) lines.push(`  图: ${v.imageUrl}`);
          lines.push(`  提示词: ${v.prompt || (v.description ? '(空；文本在描述里)' : '(空)')}`);
          if (v.negativePrompt) lines.push(`  负向: ${v.negativePrompt}`);
          if (v.description) lines.push(`  描述: ${v.description}`);
        }
        if (!value.variants?.length && !value.blockers?.length) lines.push('- 没有匹配的变体');
        for (const b of value.blockers || []) lines.push(`  ✗ ${b}`);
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

      let asset = null;
      let variants = [];
      let onlyCandidates = false;
      let updated = false;
      const wantPrompt = args?.prompt !== undefined;
      const wantNegative = args?.negativePrompt !== undefined;
      const wantDescription = args?.description !== undefined;

      if (state && token && !blockers.length) {
        const nameNeedle = String(args?.assetName || '').trim();
        const variantNeedle = String(args?.variantName || '').trim();
        const variantId = String(args?.variantId || '').trim();
        const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=100`, { token });
        const assets = assetsRes.json?.data?.items || [];
        for (const candidate of assets) {
          if (!assetMayContain(candidate, nameNeedle)) continue;
          const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${candidate.id}/variants`, { token });
          const items = vs.json?.data?.items || [];
          const hits = items.filter((v) => matchVariant(v, {
            variantId,
            variantName: variantNeedle,
            assetName: nameNeedle,
            assetType: candidate.assetType,
          }));
          if (hits.length) {
            asset = candidate;
            const active = variantId ? hits : filterDetailVariants(hits, { includeCandidates: args?.includeCandidates === true });
            if (!active.length) {
              onlyCandidates = true;
              blockers.push(`「${candidate.name || ''}」只匹配到历史候选快照；要看快照传 includeCandidates=true`);
              variants = hits;
            } else {
              variants = args?.includeCandidates === true
                ? [...active, ...candidateSnapshotsFor(items, active)]
                : active;
            }
            break;
          }
        }
        if (!asset) blockers.push('找不到目标资产（检查 assetName / variantName / variantId）');

        // 写回（不重新生成）
        if (asset && variants.length && (wantPrompt || wantNegative || wantDescription)) {
          if (onlyCandidates && args?.includeCandidates !== true) {
            blockers.push('匹配到的都是历史候选快照，已拒绝写回：要改快照请显式传 includeCandidates=true');
          } else if (variants.length > 1 && !variantId && !variantNeedle) {
            blockers.push(`匹配到 ${variants.length} 个变体，写入需要指定 variantName / variantId`);
          } else {
            for (const v of variants) {
              const currentPrompt = String(v.prompt || '');
              const currentDesc = String(v.description || '');
              const mode = String(args?.promptMode || 'replace') === 'append' ? 'append' : 'replace';
              const body = {};
              if (wantPrompt) {
                const next = mode === 'replace'
                  ? String(args.prompt || '')
                  : `${currentPrompt}\n\n${String(args.prompt || '')}`.trim();
                if (!currentPrompt && currentDesc) body.description = mode === 'replace' ? String(args.prompt || '') : `${currentDesc}\n\n${String(args.prompt || '')}`.trim();
                else body.prompt = next;
              }
              if (wantNegative) body.negativePrompt = String(args.negativePrompt || '');
              if (wantDescription) body.description = String(args.description || '');
              if (!Object.keys(body).length) continue;
              const upd = await httpJson(`${base}/api/v1/story-asset-variants/${v.id}`, { method: 'POST', token, body });
              if (upd.status !== 200) {
                blockers.push(`写回失败（${upd.status}）：${String(upd.json?.error || upd.json?.message || '').slice(0, 120)}`);
              } else {
                updated = true;
                if (body.prompt !== undefined) v.prompt = body.prompt;
                if (body.negativePrompt !== undefined) v.negativePrompt = body.negativePrompt;
                if (body.description !== undefined) v.description = body.description;
              }
            }
          }
        }

        // 分镜引用
        if (asset && variants.length && args?.includeShots !== false) {
          try {
            const shotsRes = await httpJsonPaged(`${base}/api/v1/story-episodes/${await resolveEpisodeId(base, token, state)}/shots`, { token });
            const shots = shotsRes.json?.data?.items || [];
            for (const v of variants) {
              const needle = String(v.name || '');
              const refs = [];
              for (const shot of shots) {
                const promptText = String(shot.prompt || '');
                if (!needle) continue;
                if (promptText.includes(needle) || promptText.includes(String(v.id || ''))) refs.push(Number(shot.shotNo) || 0);
              }
              v.shotRefs = [...new Set(refs)].filter(Boolean).sort((a, b) => a - b);
            }
          } catch { /* 引用可选 */ }
        }
      }

      // 改过提示词/负向 → 之前的人工审查结论失效，置 false 让后续审查重新过一遍。
      if (updated && (wantPrompt || wantNegative || wantDescription)) {
        try {
          const latestState = readRunState(runId);
          if (latestState && typeof latestState === 'object') {
            writeRunState(runId, { ...latestState, assetPromptsConfirmed: false });
          }
        } catch { /* state 写失败不影响平台写回 */ }
      }
      return compactNulls({
        ok: blockers.length === 0,
        runId,
        updated,
        asset: asset
          ? {
              assetId: String(asset.id || ''),
              assetName: String(asset.name || ''),
              assetType: String(asset.assetType || ''),
              assetDescription: String(asset.description || ''),
              referenceImageUrl: String(asset.referenceImageUrl || ''),
            }
          : null,
        variants: variants.map((v) => ({
          variantId: String(v.id || ''),
          variantName: String(v.name || ''),
          variantType: String(v.variantType || ''),
          prompt: String(v.prompt || ''),
          negativePrompt: String(v.negativePrompt || ''),
          description: String(v.description || ''),
          imageUrl: String(v.imageUrl || ''),
          thumbnailUrl: String(v.thumbnailUrl || ''),
          userFileId: Number(v.userFileId) || 0,
          confirmed: v.metadata?.confirmed === true,
          isCandidate: isCandidateVariant(v),
          shotRefs: Array.isArray(v.shotRefs) ? v.shotRefs : [],
        })),
        blockers,
      });
    },
  });
}