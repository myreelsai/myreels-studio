import { defineTool } from '@deepseek-ai/dsh-tools';
import { configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import {
  updateAssetVariant,
  updateStoryAsset,
  syncGeneratedResult,
  resolveUserFileIdByUrl,
} from '../story/client.js';
import { variantImageOf, stripMediaQuery } from '../story/candidates.js';
import { objectKeyOfMediaUrl } from '../story/client.js';

function pickText(...values) {
  for (const value of values) {
    const text = String(value || '').trim();
    if (text) return text;
  }
  return '';
}

export default function createTool(config) {
  return defineTool({
    name: 'myreels_asset_apply',
    description: '把抽卡得到的某张候选图应用为变体图或资产主图（不重新生成、不扣点）。候选 id 来自 myreels_run_advance(candidates=N) 的返回值。',
    parameters: {
      runId: { type: 'string', description: 'run_start / episode_add 返回的 runId' },
      candidateId: { type: 'string', description: '候选变体 id（run_advance 抽卡返回的 draws[].candidateId）' },
      assetId: { type: 'string', description: '资产 id（可空，用 assetName 查）' },
      assetName: { type: 'string', description: '资产名（精确匹配）' },
      variantName: { type: 'string', description: '目标变体名（变体候选要应用到的那个变体；为空则应用为主图）' },
      target: { type: 'string', description: 'variant / main（默认按 variantName 是否为空自动判断）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          target: { type: 'string' },
          assetId: { type: 'string' },
          assetName: { type: 'string' },
          variantId: { type: 'string' },
          variantName: { type: 'string' },
          candidateId: { type: 'string' },
          imageUrl: { type: 'string' },
          userFileId: { type: 'number' },
          method: { type: 'string' },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(args, value) {
        const who = value.assetName || args?.assetName || value.assetId || args?.assetId || '';
        const variantLabel = value.variantName || args?.variantName || '';
        // 变体名通常已含资产名（如「草棚·日间默认视角」），避免显示成「草棚·草棚·…」。
        const targetLabel = variantLabel
          ? (who && variantLabel.startsWith(who) ? '' : `·${variantLabel}`)
          : (value.target === 'main' || !value.target ? '（主图）' : '');
        const shownName = variantLabel && targetLabel === '' ? variantLabel : `${who}${targetLabel}`;
        const lines = [`asset_apply ${shownName}: ${value.ok ? 'ok' : '失败'}`];
        if (value.ok) {
          lines.push(`- 候选: ${String(value.candidateId || '').slice(0, 8)} → ${value.target}`);
          lines.push(`- 图: ${value.imageUrl || '(空)'}`);
          lines.push(`- userFileId: ${value.userFileId || '(空)'} | 方式: ${value.method || '-'}`);
        }
        for (const b of value.blockers || []) lines.push(`  · ${b}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const blockers = [];
      const runId = pickText(args?.runId);
      const candidateId = pickText(args?.candidateId);
      const state = readRunState(runId);
      if (!state) blockers.push(`找不到 state：${runId || '(空)'}`);
      if (!candidateId) blockers.push('缺少 candidateId');
      const token = await loginToken(base, credentialsOf(cfg));
      if (!token) blockers.push('登录态无效，请先完成 MyReels SSO 登录');
      if (blockers.length) return { ok: false, blockers };

      const assetIdArg = pickText(args?.assetId);
      const assetNameArg = pickText(args?.assetName);
      const variantNameArg = pickText(args?.variantName);
      const targetMode = pickText(args?.target) || (variantNameArg ? 'variant' : 'main');

      // 1) 目标资产 + 变体
      const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=200`, { token });
      const assets = assetsRes.json?.data?.items || [];
      let asset = null;
      if (assetIdArg) asset = assets.find((item) => String(item.id) === assetIdArg);
      if (!asset && assetNameArg) asset = assets.find((item) => [item.name, item.displayName].some((n) => String(n || '') === assetNameArg));
      const listVariants = async (assetId) => {
        const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${assetId}/variants`, { token });
        return vs.json?.data?.items || [];
      };
      const findVariantById = async (variantId) => {
        for (const item of assets) {
          const hit = (await listVariants(item.id)).find((v) => String(v.id) === variantId);
          if (hit) return { asset: item, variant: hit };
        }
        return null;
      };
      if (!asset && candidateId) {
        const found = await findVariantById(candidateId);
        if (found) asset = found.asset;
      }
      if (!asset) return { ok: false, blockers: ['找不到目标资产（传 assetName 或 assetId）'] };

      let targetVariant = null;
      if (targetMode === 'variant') {
        const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${asset.id}/variants`, { token });
        const variants = (vs.json?.data?.items || []).filter((v) => !['asset_candidate', 'variant_candidate'].includes(String(v.variantType || '')));
        if (variantNameArg) targetVariant = variants.find((v) => String(v.name || '').trim() === variantNameArg) || null;
        else if (variants.length === 1) targetVariant = variants[0];
        if (!targetVariant) return { ok: false, blockers: [`找不到目标变体：${variantNameArg || '(多个变体，请传 variantName)'}`] };
      }

      // 2) 读取候选的图与 userFile
      let candidate = (await listVariants(asset.id)).find((v) => String(v.id) === candidateId) || null;
      if (!candidate) {
        const found = await findVariantById(candidateId);
        candidate = found?.variant || null;
      }
      if (!candidate) return { ok: false, blockers: [`读不到候选变体：${candidateId}（不在该项目的资产变体里）`] };
      const candidateType = String(candidate.variantType || '');
      if (!['asset_candidate', 'variant_candidate'].includes(candidateType)) {
        return { ok: false, target: targetMode, assetId: String(asset.id), assetName: String(asset.name || asset.displayName || ''), candidateId, blockers: [`${candidateId.slice(0, 8)} 不是抽卡候选（variantType=${candidateType || '空'}），拒绝应用`] };
      }
      let { imageUrl, userFileId } = variantImageOf(candidate);
      let thumbnailUrl = String(candidate.thumbnailUrl || candidate.thumbnail_url || '');
      let taskId = String(candidate.taskId || candidate.task_id || '').trim();
      if (!imageUrl && taskId) {
        const task = await httpJson(`${base}/api/v1/tasks/${taskId}`, { token }).catch(() => null);
        imageUrl = String(task?.json?.data?.resultUrls?.[0]?.url || '');
      }
      if (!imageUrl && candidate.metadata?.resultFile?.url) imageUrl = String(candidate.metadata.resultFile.url);
      if (!imageUrl) return { ok: false, blockers: ['候选还没有可用的图（可能仍在生成中）'] };
      // 任务结果地址可能带签名 token：落库前剥掉 query，只留稳定对象路径。
      const storedImageUrl = stripMediaQuery(imageUrl);
      if (!userFileId) {
        userFileId = Number(await resolveUserFileIdByUrl(base, token, imageUrl, taskId, { storyProjectId: state.projectId }).catch(() => '')) || 0;
      }
      if (targetMode === 'variant' && !userFileId) {
        return { ok: false, blockers: ['解析不到候选对应的 userFile，无法写回文件绑定（避免 imageUrl 与 userFileId 不一致）'] };
      }

      // 3) 应用：变体先走生成结果同步（与 WebUI 选候选同一条路径），失败再直接改图
      let method = '';
      if (targetMode === 'variant') {
        const sync = await syncGeneratedResult(base, token, {
          targetType: 'asset_variant',
          storyProjectId: state.projectId,
          storyAssetId: asset.id,
          variantId: candidateId,
          parentVariantId: targetVariant.id,
          variantType: String(candidate.variantType || 'variant_candidate'),
          outputType: 'image',
          url: storedImageUrl,
          ...(userFileId ? { userFileId } : {}),
          ...(taskId ? { taskId } : {}),
        }).catch(() => null);
        if (sync && sync.status >= 200 && sync.status < 300) method = 'sync';
        const afterList = await listVariants(asset.id).catch(() => []);
        const afterImage = variantImageOf(afterList.find((v) => String(v.id) === targetVariant.id) || {}).imageUrl;
        if (!afterImage || afterImage === variantImageOf(targetVariant).imageUrl) {
          const patch = await updateAssetVariant(base, token, targetVariant.id, {
            imageUrl: storedImageUrl,
            ...(thumbnailUrl ? { thumbnailUrl } : {}),
            ...(userFileId ? { userFileId } : {}),
            ...(taskId ? { taskId } : {}),
            metadata: {
              selectedCandidateVariantId: candidateId,
              selectedCandidateAt: new Date().toISOString(),
              ...(taskId ? { selectedCandidateTaskId: taskId } : {}),
              ...(userFileId ? { selectedUserFileId: userFileId } : {}),
            },
          }).catch(() => null);
          if (patch && patch.status >= 200 && patch.status < 300) method = method ? `${method}+patch` : 'patch';
          else blockers.push(`写回变体失败：HTTP ${patch?.status || '?'} ${String(patch?.text || '').slice(0, 140)}`);
        }
      } else {
        const patch = await updateStoryAsset(base, token, asset.id, {
          referenceImageUrl: storedImageUrl,
          ...(userFileId ? { referenceUserFileId: userFileId } : {}),
          metadata: { selectedCandidateVariantId: candidateId, selectedCandidateAt: new Date().toISOString() },
        }).catch(() => null);
        if (patch && patch.status >= 200 && patch.status < 300) method = 'asset-main';
        else blockers.push(`写回主图失败：HTTP ${patch?.status || '?'} ${String(patch?.text || '').slice(0, 140)}`);
      }

      // 4) 写后回读校验：平台没接收就明确报错，不假装成功
      if (!blockers.length) {
        const verifyList = await listVariants(asset.id).catch(() => []);
        if (targetMode === 'variant') {
          const applied = verifyList.find((v) => String(v.id) === String(targetVariant.id)) || {};
          const now = variantImageOf(applied);
          const sameFile = userFileId ? Number(now.userFileId) === Number(userFileId) : Boolean(now.imageUrl);
          const samePath = objectKeyOfMediaUrl(now.imageUrl) === objectKeyOfMediaUrl(storedImageUrl);
          if (!now.imageUrl || !samePath || !sameFile) {
            blockers.push(`写回后校验不一致：期望 ${String(storedImageUrl).slice(-40)} / file ${userFileId}，实际 ${String(now.imageUrl).slice(-40)} / file ${now.userFileId}`);
          }
        } else {
          const assetsAgain = (await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=200`, { token }).catch(() => null))?.json?.data?.items || [];
          const applied = assetsAgain.find((item) => String(item.id) === String(asset.id)) || {};
          const nowUrl = String(applied.referenceImageUrl || '');
          const sameFile = userFileId ? Number(applied.referenceUserFileId) === Number(userFileId) : Boolean(nowUrl);
          const samePath = objectKeyOfMediaUrl(nowUrl) === objectKeyOfMediaUrl(storedImageUrl);
          if (!nowUrl || !samePath || !sameFile) {
            blockers.push(`主图写回后校验不一致：期望 ${String(imageUrl).slice(-40)} / file ${userFileId}，实际 ${String(nowUrl).slice(-40)} / file ${applied.referenceUserFileId}`);
          }
        }
      }

      return compactNulls({
        ok: !blockers.length,
        target: targetMode,
        assetId: String(asset.id),
        assetName: String(asset.name || asset.displayName || ''),
        ...(targetVariant ? { variantId: String(targetVariant.id), variantName: String(targetVariant.name || '') } : {}),
        candidateId,
        ...(method ? { imageUrl: storedImageUrl } : {}),
        ...(userFileId ? { userFileId } : {}),
        ...(method ? { method } : {}),
        blockers,
      });
    },
  });
}
