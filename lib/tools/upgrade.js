import { defineTool } from '@deepseek-ai/dsh-tools';
import { configOf } from '../config.js';
import { upgradePlugin } from '../upgrade.js';
import { compactNulls } from '../core/util.js';

export default function createTool(config, runtime = {}) {
  return defineTool({
    name: 'myreels_upgrade',
    description:
      '升级 MyReels Studio 插件到最新版并让它立即生效：本地 Git 克隆会 git pull 最新发布分支并通过 DSH HMR 热重载（版本升级后仍建议重启 DSH 确认完全生效）；GitHub 网络安装副本会返回 DSH plugin_manager 的重装步骤，agent 需立即按 steps 调用 plugin_manager 完成。用户说“升级/更新 myreels studio 插件”时调用。不会覆盖本地未提交修改，不会自动切换分支。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          mode: { type: 'string' },
          status: { type: 'string' },
          message: { type: 'string' },
          error: { type: 'string' },
          fromVersion: { type: 'string' },
          toVersion: { type: 'string' },
          fromSha: { type: 'string' },
          toSha: { type: 'string' },
          branch: { type: 'string' },
          alreadyLatest: { type: 'boolean' },
          dirty: { type: 'boolean' },
          reload: { type: 'string' },
          needsPluginManager: { type: 'boolean' },
          action: { type: 'string' },
          packageName: { type: 'string' },
          installTarget: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, value) {
        const lines = [`MyReels Studio 升级：${value.ok ? 'OK' : '失败'}（${value.mode || '-'} / ${value.status || '-'}）`];
        if (value.fromVersion || value.toVersion) {
          const ver = `v${value.fromVersion || '?'} → v${value.toVersion || '?'}`;
          const sha = value.fromSha || value.toSha ? `（${value.fromSha || '?'} → ${value.toSha || '?'}）` : '';
          lines.push(`- 版本：${ver}${sha}${value.branch ? ` · 分支 ${value.branch}` : ''}`);
        }
        if (value.message) lines.push(`- ${value.message}`);
        if (value.steps?.length) {
          lines.push('请立即依次调用 DSH plugin_manager（用户无需任何操作）：');
          for (const step of value.steps) lines.push(`  · ${step}`);
        }
        if (value.reload) lines.push(`- 重载：${value.reload}`);
        if (value.error && value.error !== value.message) lines.push(`- 错误：${value.error}`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    async execute() {
      const result = await upgradePlugin({ config: configOf(config), runtime });
      return compactNulls(result);
    },
  });
}
