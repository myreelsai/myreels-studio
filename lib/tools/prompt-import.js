import { defineTool } from '@deepseek-ai/dsh-tools';
import { configOf } from '../config.js';
import { apiBaseOf } from '../core/base.js';
import { credentialsOf, loginToken } from '../core/auth.js';
import { readRunState } from '../core/state.js';
import { compactNulls } from '../core/util.js';
import { importPromptBatch, promptImportOptionsFromArgs } from '../story/prompt-transfer-service.js';

export default function createTool(config) {
  return defineTool({
    name: 'myreels_prompt_import',
    description:
      '导入提示词到故事台：读取 myreels_prompt_export 导出并优化后的 TXT（兼容故事台 WebUI 单集导出格式），按清单/集号+分镜号匹配并 PUT 回写 shot.prompt、description、视频提示词草稿元数据。默认 dryRun=true 只预检（不写入）；预检无阻断后由 Agent 直接 dryRun=false 写入并汇报（无需再次询问用户）。导入时会规范参考图标签、补回旧提示词/变体里缺失的参考图绑定，并按画面描述保守补绑唯一可确定的有图资产（台词/音效/画外音不触发）；任何未解析/缺图/歧义标签都会按分镜拦截，避免写回后缺参考图。回写前还会按当前视频模型校验提示词长度与参考图数量，超限的优化稿同样拦截，确保通过的分镜可直接进入生成前检查。按分镜默认拒绝改动台词（除非用户明确同意并传 allowDialogueChange=true）；导出后被他人改过的分镜默认拦截（force=true 才覆盖）。导入不删除已有分镜/视频/资产；生成前仍应正常跑 refcheck/preflight/shot_audit/dialogue_fit。',
    parameters: {
      filePath: { type: 'string', description: '要导入的 TXT 路径（导出文件；单集文件也兼容 WebUI 的 === 分镜 No. N === 格式）' },
      manifestPath: { type: 'string', description: '同名清单 JSON 路径（可空=自动读取同目录 <name>.manifest.json；没有清单时按集号+分镜号匹配，需要 projectId/runId）' },
      projectId: { type: 'string', description: '故事项目 id（可空；默认取清单或 runId 对应项目）' },
      runId: { type: 'string', description: 'runId（可空；用于补项目与默认集号）' },
      episodeNo: { type: 'number', description: '单集 TXT 没有集标记时的目标集号（可空；默认取清单唯一集或 runId 所在集）' },
      dryRun: { type: 'boolean', description: '默认 true=只预演校验，不写入故事台；确认无误后传 false 才真正写入' },
      allowDialogueChange: { type: 'boolean', description: '允许改动台词（默认 false）：只有用户明确同意改台词时才可传 true' },
      force: { type: 'boolean', description: '强制覆盖导出后已在故事台被修改过的分镜（默认 false=拦截冲突）' },
      repairRefs: { type: 'boolean', description: '默认 true：规范参考图标签、补回缺失绑定（旧提示词标签 + 分镜变体已绑定的参考图），并按画面描述保守补绑唯一可确定的有图资产' },
      bindMentions: { type: 'boolean', description: '默认 true：启用画面描述的保守补绑（只认变体正名/角色正名+造型短名，台词/音效/画外音不触发；同角色多造型不确定时只报候选不猜）；传 false 关闭，只补回旧绑定' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          dryRun: { type: 'boolean' },
          filePath: { type: 'string' },
          manifestPath: { type: 'string' },
          projectId: { type: 'string' },
          projectTitle: { type: 'string' },
          episodes: { type: 'array', items: { type: 'number' } },
          totalEntries: { type: 'number' },
          matched: { type: 'number' },
          planned: { type: 'number' },
          updated: { type: 'number' },
          unchanged: { type: 'number' },
          refsAdded: { type: 'number' },
          refsNormalized: { type: 'number' },
          shotsWithRefsRepaired: { type: 'array', items: { type: 'string' } },
          applied: { type: 'array', items: { type: 'string' } },
          blocked: { type: 'array', items: { type: 'string' } },
          failed: { type: 'array', items: { type: 'string' } },
          ignored: { type: 'array', items: { type: 'string' } },
          unresolvedRefs: { type: 'array', items: { type: 'string' } },
          warnings: { type: 'array', items: { type: 'string' } },
          blockers: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, value) {
        const mode = value.dryRun ? '预检（dryRun=true，未写入）' : '写入';
        const lines = [`导入提示词：${value.ok ? 'OK' : '有问题'}（${mode}）`];
        if (value.filePath) lines.push(`- TXT：${value.filePath}`);
        if (value.manifestPath) lines.push(`- 清单：${value.manifestPath}`);
        if (value.projectTitle || value.projectId) lines.push(`- 项目：${value.projectTitle || value.projectId}（${value.projectId}）`);
        lines.push(`- 文件分镜：${value.totalEntries || 0} 个；匹配：${value.matched || 0} 个；${value.dryRun ? '将更新' : '计划更新'}：${value.planned || 0} 个；${value.dryRun ? '无需改动' : '已写入'}：${value.dryRun ? (value.unchanged || 0) : (value.updated || 0)} 个；内容未变：${value.unchanged || 0} 个`);
        if (value.refsAdded || value.refsNormalized) {
          lines.push(`- 参考图绑定修复：补回/补绑 ${value.refsAdded || 0} 个标签，规范化 ${value.refsNormalized || 0} 处（${(value.shotsWithRefsRepaired || []).length} 个分镜）`);
          for (const item of (value.shotsWithRefsRepaired || []).slice(0, 30)) lines.push(`  · ${item}`);
          if ((value.shotsWithRefsRepaired || []).length > 30) lines.push(`  · 其余 ${value.shotsWithRefsRepaired.length - 30} 个分镜的修复明细省略`);
        }
        if ((value.applied || []).length) {
          lines.push(`- 已写入分镜（${value.applied.length}）：${value.applied.slice(0, 24).join('、')}${value.applied.length > 24 ? ' 等' : ''}`);
        }
        if (value.dryRun && value.ok && value.planned > 0) {
          lines.push('- 预检通过：用户已授权批量优化时，按相同参数直接传 dryRun=false 写入并汇报，无需再次询问用户；有提示候选的绑定请先确认优化稿已写准确标签。');
        }
        if (!value.dryRun && value.ok && value.updated === 0 && value.planned === 0) {
          lines.push('- 文件内容与故事台当前提示词一致（或全部无需改动），没有写入任何分镜。');
        }
        for (const item of value.blocked || []) lines.push(`  ! 拦截：${item}`);
        for (const item of value.failed || []) lines.push(`  ! 失败：${item}`);
        for (const item of value.unresolvedRefs || []) lines.push(`  ! 参考图未完全解析：${item}`);
        for (const item of value.warnings || []) lines.push(`  · 提示：${item}`);
        for (const item of value.ignored || []) lines.push(`  · 忽略：${item}`);
        for (const item of value.blockers || []) lines.push(`  · 阻断：${item}`);
        if (!value.dryRun && (value.updated || 0) > 0) {
          lines.push('- 下一步：生成前仍按原流程跑 myreels_refcheck / myreels_preflight / myreels_shot_audit（台词时长用 myreels_dialogue_fit）；参考图有未解析项时先修复再生成。');
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute(args) {
      const cfg = configOf(config);
      const base = apiBaseOf(config);
      const blockers = [];
      const runId = String(args?.runId || '');
      const state = runId ? readRunState(runId) : null;
      if (runId && !state) blockers.push(`找不到 run state：${runId}`);
      if (blockers.length) {
        return compactNulls({ ok: false, dryRun: args?.dryRun !== false, blockers });
      }
      const projectId = String(args?.projectId || state?.projectId || '');
      const episodeNo = Number(args?.episodeNo || state?.episodeNo || 0) || 0;
      const token = await loginToken(base, credentialsOf(cfg));
      const flags = promptImportOptionsFromArgs(args);
      const result = await importPromptBatch({
        base,
        token,
        filePath: String(args?.filePath || ''),
        manifestPath: String(args?.manifestPath || ''),
        projectId,
        episodeNo,
        ...flags,
      });
      return compactNulls(result);
    },
  });
}
