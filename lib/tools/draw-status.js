import { defineTool } from '@deepseek-ai/dsh-tools';
import { configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState, updateRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { httpJson, httpJsonPaged } from '../core/http.js';
import { resolveUserFileIdByUrl } from '../story/client.js';
import { parseDrawClientKey } from '../story/candidates.js';
import { applyCandidateImage } from '../story/apply-candidate.js';

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'canceled', 'error']);
const OPEN = new Set(['pending', 'queued', 'processing', 'running', 'in_progress', '']);

function num(value) {
  return Number(value || 0) || 0;
}

export default function createTool(config) {
  return defineTool({
    name: 'myreels_draw_status',
    description: '查询本 run 未完成的抽卡任务（单次查询，不等待）。已完成且有图的候选默认自动设为当前图；用于异步抽卡后 30 秒一次的轮询。',
    parameters: {
      runId: { type: 'string', description: 'run_start / episode_add 返回的 runId' },
      autoApply: { type: 'boolean', description: '查到已完成候选后是否自动设为当前图（默认 true）' },
      limit: { type: 'number', description: '本次最多查几条未完成任务（默认全部）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          runId: { type: 'string' },
          stage: { type: 'string' },
          checkedCount: { type: 'number' },
          completedCount: { type: 'number' },
          pendingCount: { type: 'number' },
          applied: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                candidateId: { type: 'string' },
                target: { type: 'string' },
                variantId: { type: 'string' },
                ok: { type: 'boolean' },
                method: { type: 'string' },
                archivedCandidateId: { type: 'string' },
                imageUrl: { type: 'string' },
                error: { type: 'string' },
              },
            },
          },
          draws: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                candidateId: { type: 'string' },
                taskId: { type: 'string' },
                status: { type: 'string' },
                url: { type: 'string' },
                clientKey: { type: 'string' },
              },
            },
          },
          blockers: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
        },
      },
      render(args, value) {
        const lines = [`draw_status ${value.runId?.slice(0, 8) || ''}: 查 ${value.checkedCount ?? 0} 条，完成 ${value.completedCount ?? 0}，仍在跑 ${value.pendingCount ?? 0}`];
        for (const row of value.draws || []) {
          lines.push(`  · 候选 ${String(row.candidateId || '').slice(0, 8)} ${row.status}${row.url ? ' 有图' : ''}`);
        }
        for (const row of value.applied || []) {
          lines.push(`  · 设图 ${row.ok ? 'ok' : '失败'}: ${row.target === 'main' ? '主图' : String(row.variantId || '').slice(0, 8)} ← 候选 ${String(row.candidateId || '').slice(0, 8)}${row.ok ? '' : ` (${row.error || ''})`}`);
        }
        for (const item of value.blockers || []) lines.push(`  ! ${item}`);
        if (value.message) lines.push(`  ${value.message}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf();
      const base = apiBaseOf(cfg);
      const credentials = credentialsOf();
      const token = await loginToken(base, credentials).catch(() => '');
      if (!token) return { ok: false, blockers: ['未登录：请点击 DSH 左栏的【MyReels Studio】，在任务列表面板点【登录】按钮，用 MyReels 网页授权'] };
      const runId = String(args?.runId || '').trim();
      if (!runId) return { ok: false, blockers: ['缺少 runId'] };
      const state = readRunState(runId);
      if (!state?.projectId) return { ok: false, blockers: [`找不到 run：${runId}`] };

      const rows = (Array.isArray(state.candidateDraws) ? state.candidateDraws : [])
        .filter((row) => row && row.taskId && !TERMINAL.has(String(row.status || '').toLowerCase()))
        .slice(0, Math.max(1, num(args?.limit) || 999));
      if (!rows.length) {
        return {
          ok: true,
          runId,
          stage: 'DRAWS_DONE',
          checkedCount: 0,
          completedCount: 0,
          pendingCount: 0,
          applied: [],
          draws: [],
          blockers: [],
          message: '没有待查询的抽卡任务（都已结束）',
        };
      }

      const blockers = [];
      const draws = [];
      const applied = [];
      const autoApply = args?.autoApply !== false;
      const assetCache = new Map();
      const rowUpdates = new Map();

      const listVariants = async (assetId) => {
        const res = await httpJsonPaged(`${base}/api/v1/story-assets/${assetId}/variants`, { token });
        return res.json?.data?.items || [];
      };
      const findAssetByVariantId = async (variantId) => {
        if (assetCache.has(variantId)) return assetCache.get(variantId);
        const assets = (await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=200`, { token })).json?.data?.items || [];
        for (const asset of assets) {
          const variants = await listVariants(asset.id).catch(() => []);
          if (variants.some((v) => String(v.id) === String(variantId))) {
            assetCache.set(variantId, asset);
            return asset;
          }
        }
        return null;
      };

      for (const row of rows) {
        const task = await httpJson(`${base}/api/v1/tasks/${row.taskId}`, { token }).catch((error) => ({ error }));
        if (task?.status === 401 || task?.status === 403) {
          blockers.push('登录态失效（401/403），本轮查询中止；请重新登录后再查');
          break;
        }
        const data = task?.json?.data || {};
        const status = String(data.status || '');
        const url = String(data.resultUrls?.[0]?.url || '');
        const parsed = parseDrawClientKey(row.clientKey);
        const next = {
          ...row,
          status: status || row.status || 'pending',
          ...(url ? { url } : {}),
        };
        draws.push({
          candidateId: String(row.candidateId || ''),
          taskId: String(row.taskId || ''),
          status: next.status,
          url,
          clientKey: String(row.clientKey || ''),
        });

        if (status === 'completed' && url && autoApply && parsed) {
          const asset = parsed.kind === 'asset'
            ? ((await httpJsonPaged(`${base}/api/v1/story-projects/${state.projectId}/assets?page=1&limit=200`, { token })).json?.data?.items || []).find((item) => String(item.id) === parsed.id)
            : await findAssetByVariantId(parsed.id);
          if (!asset) {
            applied.push({ candidateId: String(row.candidateId || ''), target: parsed.kind === 'asset' ? 'main' : 'variant', variantId: parsed.kind === 'variant' ? parsed.id : '', ok: false, method: '', imageUrl: '', error: '找不到候选所属资产' });
          } else {
            const fileUserId = num(await resolveUserFileIdByUrl(base, token, url, row.taskId, { storyProjectId: state.projectId }).catch(() => '')) || 0;
            const result = await applyCandidateImage({
              base,
              token,
              storyProjectId: state.projectId,
              canvasProjectId: Number(state.canvasProjectId || 0),
              canvasProjectGroupId: Number(state.groupId || 0),
              assetId: asset.id,
              targetType: parsed.kind === 'asset' ? 'main' : 'variant',
              targetVariantId: parsed.kind === 'variant' ? parsed.id : '',
              candidateId: String(row.candidateId || ''),
              imageUrl: url,
              userFileId: fileUserId,
              taskId: String(row.taskId || ''),
              listVariants,
            }).catch((error) => ({ ok: false, blockers: [String(error?.message || error)] }));
            applied.push({
              candidateId: String(row.candidateId || ''),
              target: parsed.kind === 'asset' ? 'main' : 'variant',
              variantId: parsed.kind === 'variant' ? parsed.id : '',
              ok: Boolean(result?.ok),
              method: String(result?.method || ''),
              ...(result?.archivedCandidateId ? { archivedCandidateId: String(result.archivedCandidateId) } : {}),
              imageUrl: String(result?.imageUrl || ''),
              ...(result?.ok ? {} : { error: String((result?.blockers || []).join('；') || '应用失败') }),
            });
            if (!result?.ok) blockers.push(`自动设图失败：${String((result?.blockers || []).join('；') || '未知原因')}`);
          }
        }
        // 记录本行更新，循环结束后持锁合并进最新 state（避免覆盖并行提交的新抽卡记录）
        rowUpdates.set(String(row.taskId || ''), { status: next.status, ...(url ? { url } : {}), lastCheckedAt: new Date().toISOString() });
      }

      updateRunState(runId, (fresh) => ({
        ...fresh,
        lastDrawCheckAt: new Date().toISOString(),
        candidateDraws: (Array.isArray(fresh.candidateDraws) ? fresh.candidateDraws : []).map((item) => {
          const upd = rowUpdates.get(String(item?.taskId || ''));
          return upd ? { ...item, ...upd } : item;
        }),
      }));

      const pendingCount = draws.filter((row) => !TERMINAL.has(String(row.status).toLowerCase())).length;
      const completedCount = draws.filter((row) => String(row.status).toLowerCase() === 'completed').length;
      return compactNulls({
        ok: blockers.length === 0,
        runId,
        stage: pendingCount ? 'ASSETS_DRAWING' : 'ASSETS_DRAWN',
        checkedCount: draws.length,
        completedCount,
        pendingCount,
        applied,
        draws,
        blockers,
        ...(pendingCount ? { message: `还有 ${pendingCount} 张在生成，约 30 秒后再查一次` } : {}),
      });
    },
  });
}
