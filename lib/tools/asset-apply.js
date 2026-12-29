import { defineTool } from '@deepseek-ai/dsh-tools';
import { configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { resolveUserFileIdByUrl } from '../story/client.js';
import { variantImageOf, stripMediaQuery } from '../story/candidates.js';
import { applyCandidateImage } from '../story/apply-candidate.js';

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
    description: '把抽卡得到的某张候选图应用为变体图或资产主图（不重新生成、不扣点）。应用前会把被替换的旧图自动存成候选「旧图快照·…」。',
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
          archivedCandidateId: { type: 'string' },
          archiveNote: { type: 'string' },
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
          if (value.archivedCandidateId) lines.push(`- 旧图已存为候选: ${String(value.archivedCandidateId).slice(0, 8)}（故事台可切回）`);
        }
        if (value.archiveNote) lines.push(`  ! ${value.archiveNote}`);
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
      if (!token) blockers.push('登录态无效：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权后重试（不要给用户发本机地址/插件路由链接）');
      if (blockers.length) return { ok: false, blockers };

      const assetIdArg = pickText(args?.assetId);
      const assetNameArg = pickText(args?.assetName);
      const variantNameArg = pickText(args?.variantName);
      const targetMode = pickText(args?.target) || (variantNameArg ? 'variant' : 'main');
      const listVariants = async (assetId) => {
        const vs = await httpJsonPaged(`${base}/api/v1/story-assets/${assetId}/variants`, { token });
        return vs.json?.data?.items || [];
      };

      // 1) 目标资产 + 变体（只认非候选变体）
      const assetsRes = await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=200`, { token });
      const assets = assetsRes.json?.data?.items || [];
      let asset = null;
      if (assetIdArg) asset = assets.find((item) => String(item.id) === assetIdArg);
      if (!asset && assetNameArg) asset = assets.find((item) => [item.name, item.displayName].some((n) => String(n || '') === assetNameArg));
      const findVariantById = async (variantId) => {
        for (const item of assets) {
          const hit = (await listVariants(item.id)).find((v) => String(v.id) === variantId);
          if (hit) return { asset: item, variant: hit };
        }
        return null;
      };
      let candidate = asset ? (await listVariants(asset.id)).find((v) => String(v.id) === candidateId) || null : null;
      if (!asset || !candidate) {
        const found = await findVariantById(candidateId);
        if (found) {
          asset = asset || found.asset;
          candidate = candidate || found.variant;
        }
      }
      if (!asset) return { ok: false, blockers: ['找不到目标资产（传 assetName 或 assetId）'] };
      if (!candidate) return { ok: false, blockers: [`读不到候选变体：${candidateId}（不在该项目的资产变体里）`] };
      const candidateType = String(candidate.variantType || '');
      if (!['asset_candidate', 'variant_candidate'].includes(candidateType)) {
        return { ok: false, target: targetMode, assetId: String(asset.id), assetName: String(asset.name || asset.displayName || ''), candidateId, blockers: [`${candidateId.slice(0, 8)} 不是抽卡候选（variantType=${candidateType || '空'}），拒绝应用`] };
      }

      let targetVariant = null;
      if (targetMode === 'variant') {
        const variants = (await listVariants(asset.id)).filter((v) => !['asset_candidate', 'variant_candidate'].includes(String(v.variantType || '')));
        if (variantNameArg) targetVariant = variants.find((v) => String(v.name || '').trim() === variantNameArg) || null;
        else if (variants.length === 1) targetVariant = variants[0];
        if (!targetVariant) return { ok: false, blockers: [`找不到目标变体：${variantNameArg || '(多个变体，请传 variantName)'}`] };
      }

      // 2) 读取候选的图与 userFile
      let { imageUrl, userFileId } = variantImageOf(candidate);
      const taskId = String(candidate.taskId || candidate.task_id || '').trim();
      if (!imageUrl && taskId) {
        const task = await httpJson(`${base}/api/v1/tasks/${taskId}`, { token }).catch(() => null);
        imageUrl = String(task?.json?.data?.resultUrls?.[0]?.url || '');
      }
      if (!imageUrl && candidate.metadata?.resultFile?.url) imageUrl = String(candidate.metadata.resultFile.url);
      if (!imageUrl) return { ok: false, blockers: ['候选还没有可用的图（可能仍在生成中）'] };
      if (!userFileId) {
        userFileId = Number(await resolveUserFileIdByUrl(base, token, imageUrl, taskId, { storyProjectId: state.projectId }).catch(() => '')) || 0;
      }
      if (targetMode === 'variant' && !userFileId) {
        return { ok: false, blockers: ['解析不到候选对应的 userFile，无法写回文件绑定（避免 imageUrl 与 userFileId 不一致）'] };
      }

      // 3) 写回（与 run_advance 自动设图共用同一份逻辑：sync → patch → 回读校验 → 旧图归档）
      const result = await applyCandidateImage({
        base,
        token,
        storyProjectId: state.projectId,
        canvasProjectId: Number(state.canvasProjectId || 0),
        canvasProjectGroupId: Number(state.groupId || 0),
        assetId: String(asset.id),
        targetType: targetMode,
        targetVariantId: targetVariant ? String(targetVariant.id) : '',
        candidateId,
        candidateVariantType: candidateType,
        imageUrl,
        userFileId,
        taskId,
        listVariants,
      }).catch((error) => ({ ok: false, blockers: [String(error?.message || error)] }));

      return compactNulls({
        ok: Boolean(result?.ok),
        target: targetMode,
        assetId: String(asset.id),
        assetName: String(asset.name || asset.displayName || ''),
        ...(targetVariant ? { variantId: String(targetVariant.id), variantName: String(targetVariant.name || '') } : {}),
        candidateId,
        ...(result?.method ? { method: String(result.method) } : {}),
        ...(result?.imageUrl ? { imageUrl: stripMediaQuery(result.imageUrl) } : {}),
        ...(result?.userFileId ? { userFileId: Number(result.userFileId) } : {}),
        ...(result?.archivedCandidateId ? { archivedCandidateId: String(result.archivedCandidateId) } : {}),
        ...(result?.archiveNote ? { archiveNote: String(result.archiveNote) } : {}),
        blockers: [...blockers, ...(Array.isArray(result?.blockers) ? result.blockers : [])],
      });
    },
  });
}
