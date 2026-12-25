import { getAction, listActions, describeAction } from '../registry.js';
import { CODES, canvasError } from '../core/errors.js';
import { buildClients, isSubaccountOperator, extractSubaccountMetadata } from '../runtime/context.js';

export async function schema(ctx) {
  const name = String(ctx.params?.name || '').trim();
  if (name) {
    const a = getAction(name);
    if (!a) throw canvasError(CODES.NOT_FOUND, `未知 action：${name}`, { stage: 'validate' });
    return { action: describeAction(a) };
  }
  return {
    actions: listActions().map((a) => ({ name: a.name, group: a.group, summary: a.summary, reads: !!a.reads, writes: !!a.writes, destructive: !!a.destructive })),
    note: '已接入：help（给用户看的用法说明）+ 只读 action（含 download）+ 元素写 action + ensure（新建/确保画布，必须绑定项目组，不创建无项目画布，创建前用户确认）+ default_canvas（项目内多画布时设默认画布，需用户确认；故事台已固定绑定时 13 拒绝）+ versions（图片版本查看/切换）+ upload（本地上传→fileId→节点）+ sync_story（故事台分镜/资产 → story-shot/story-asset 节点，按 shotId 幂等）+ 生成闭环 run/run_status/apply_result/tool/tool_status（实时优先，REST 仅在 REALTIME_DISABLED/显式 allowRestFallback 时）；尚未接入：整墙缩略图（C-07，需浏览器渲染）、G-10 自动参考图 refs 转换、G-11 批量候选、G-16 自动重抽、cancel。写 action 受 canvas.writeEnabled 开关控制（默认 true，可设 false 变只读）。',
  };
}

/**
 * User-facing usage help. The agent calls this when the user asks "画布能做什么 / 怎么用",
 * then shows data.text in the chat window (plain Chinese, examples phrased as what the user says).
 */
export async function help(ctx) {
  const groups = [
    {
      name: '看画布 / 看节点',
      examples: ['帮我看下这个项目的画布现在有什么', '把画布上的节点列出来，只要文字节点', '把第 4 个分镜节点的内容发我', '整理一下画布现在有哪些内容'],
    },
    {
      name: '加节点 / 改节点',
      examples: ['在画布上加一个文字节点，写“片名待定”', '把那个图片节点挪到右下角', '复制这个节点', '把这两个节点用线连起来', '把这几个节点分成一组', '把资产区域自动排版一下', '把这张图片节点透明度改成 0.5'],
    },
    {
      name: '上传 / 下载 / 版本',
      examples: ['把本地 D:\\xxx\\cover.png 上传到画布', '把当前这个节点的图片下载到本地', '看看这个图片节点有哪些版本，切到第 1 版'],
    },
    {
      name: '生成（图片 / 视频 / 音频）',
      examples: ['用最便宜的图片模型生成一张：一只白瓷碗放在浅灰桌面上，柔和自然光', '参考画布上的这几张图生成视频', '用这个图片模型一次生成 4 张候选', '看看有哪些可用的图片/视频模型', '确认，提交生成', '生成完成后会自动写回画布'],
    },
    {
      name: 'AI 处理 / 图片与视频工具',
      examples: ['把这张图高清化（2x）', '给这张图抠图 / 去水印 / 去标识 / 去字幕', '给这张图加暖色调滤镜、打光、扩图或放大', '把这张图做成 720 全景，或把视频转比例 / 提取音频'],
    },
    {
      name: '视频高清 / 去字幕',
      examples: ['把这段视频做高清增强（标准版/极速版）', '把这段视频去掉字幕'],
    },
    {
      name: '故事台分镜 / 资产',
      examples: ['把某一集故事台的分镜同步到画布', '把这张图片入库为角色变体图', '把这张图入库到项目素材文件夹'],
    },
    {
      name: '整张画布 / 分享',
      examples: ['把这张画布复制一份，命名为“第一集 副本”', '删除这张画布（会先让我确认）', '看看我分享过哪些画布', '把这张画布分享给指定邮箱（会先让我确认接收人）'],
    },
  ];
  const limits = [
    '生成类任务会消耗点数：我会先报预估费用，你确认后才会提交；不会自动重复扣点，任务失败或未完成不会自动重试。',
    '删除节点属于破坏性操作，需要你明确说“删除”我才会删；分组解除只解组，不会删子节点。',
    '删除整张画布需要你明确要求，并经过两步确认；只删除画布项目本身，不会删除故事项目、素材文件或成片。分享会把画布文件快照提供给指定接收人，必须明确确认接收人后才会创建，可随时撤销。',
    '你在画布页面上的操作和生成结果会实时显示；如果页面没有同步到最新内容，刷新画布即可看到。',
    '新节点（生成/添加/上传）默认放在你当前正在看的区域旁边：优先贴着你刚选中或光标附近的节点，否则放在画布最新节点旁的空白处，并自动避开已有节点，不会移动你已摆好的节点。想放到指定位置，直接说即可。',
    '视频高清增强、视频去字幕：会生成新的视频节点并自动与源视频连线，不会覆盖原视频。',
    '图片/视频处理支持高清化、去水印、重绘、缩放、扩图、滤镜、打光、抠图、去标识、去字幕、视频转比例、提取音频、制作 720 全景等。处理前我会先报预估费用，你确认后再执行；处理结果会新建节点或保留原版本，方便你对比。打光可以直接用文字描述主光方向、亮度、颜色、轮廓光等效果。',
    '用画布上的图片或视频作参考生成时，结果会自动和参考素材连线；纯文字生成不连线。想只连其中几个或完全不连线，直接说即可。',
  ];
  const notAvailable = [
    '整墙缩略图导出',
    '自动重抽',
    '取消已提交的生成任务',
    '裁剪 / 手绘编辑 / 导演台 / 720 交互查看器',
    '视频故事分析与视频故事生成（暂不提供）',
  ];
  const ensureNote = '新建画布会先确认所属故事项目和画布名，你同意后才创建；已有画布可以直接复用，需要另建可以说“新建一张”。同一个项目下有多张画布时，可以让我把某一张设为默认画布，同样会先确认目标。';
  const text = [
    '我在画布上可以帮你做这些事（直接说中文就行）：',
    ...groups.map((g, i) => `${i + 1}. ${g.name}：${g.examples.slice(0, 3).map((e) => `“${e}”`).join('、')}`),
    '',
    '使用规则：',
    `- ${ensureNote}`,
    ...limits.map((l) => `- ${l}`),
    '',
    '暂时还做不到的：',
    ...notAvailable.map((l) => `- ${l}`),
  ].join('\n');
  return {
    title: 'MyReels 画布能做什么',
    howTo: '直接告诉我想在画布上做什么；生成和处理类任务我会先报预估点数，你确认后再执行。',
    groups,
    limits,
    notAvailable,
    examples: groups.flatMap((g) => g.examples).slice(0, 12),
    ensureNote,
    text,
  };
}

export async function doctor(ctx) {
  const checks = [];
  const hints = [];
  const cfg = ctx.deps.getConfig();
  checks.push({ name: 'module_enabled', ok: cfg.enabled !== false, detail: `canvas.enabled=${cfg.enabled !== false}` });
  checks.push({ name: 'write_gate', ok: true, detail: `canvas.writeEnabled=${!!cfg.writeEnabled}（默认 true；false=只读）` });
  checks.push({ name: 'realtime_status', ok: true, detail: `realtimeEnabled=${!!cfg.realtimeEnabled}；实时客户端已接入（B2）：join→snapshot→op→flush→回读；gateway=${(() => { try { return /myreels\.(tv|ai)$/.test(new URL(ctx.deps.getRealtimeBaseUrl()).hostname); } catch { return false; } })()}` });

  const auth = ctx.deps.getAuthStatus() || {};
  checks.push({ name: 'login', ok: !!auth.hasToken && !auth.loggedOut, detail: `hasToken=${!!auth.hasToken} isSubaccount=${!!auth.isSubaccount} operatorKey=${auth.ownerKey || ''}` });
  checks.push({ name: 'api_base', ok: true, detail: ctx.deps.getApiBase() });
  checks.push({ name: 'realtime_base', ok: true, detail: ctx.deps.getRealtimeBaseUrl() });

  let token = '';
  try {
    token = await ctx.deps.getAuthToken();
  } catch { /* handled below */ }
  checks.push({ name: 'token', ok: !!token, detail: token ? 'OAuth token 可用' : '无 OAuth token（需登录）' });

  let clients = null;
  if (token) {
    try {
      clients = await buildClients(ctx);
    } catch { /* handled by fetch checks */ }
  }
  if (clients) {
    try {
      const list = await clients.canvas.listCanvases({ page: 1, limit: 1 });
      checks.push({ name: 'canvas_api', ok: true, detail: `GET /canvas/projects 可访问（返回 ${list.items.length} 条/本页，total=${list.pagination?.total ?? '?'}）` });
    } catch (error) {
      checks.push({ name: 'canvas_api', ok: false, detail: `GET /canvas/projects 失败：${error?.message || error}` });
    }
    try {
      const tools = await clients.tools.listTools();
      checks.push({ name: 'tools_api', ok: true, detail: `GET /tools 可访问（${tools.length} 条）` });
    } catch (error) {
      checks.push({ name: 'tools_api', ok: false, detail: `GET /tools 失败：${error?.message || error}` });
    }
  } else {
    checks.push({ name: 'canvas_api', ok: false, detail: '无 token，未检查' });
  }

  if (isSubaccountOperator(ctx) && clients) {
    try {
      const me = await clients.canvas.getSubaccountMe();
      const meta = extractSubaccountMetadata(me, auth.operatorSubaccountId);
      const cpg = meta?.canvasProjectGroups || {};
      checks.push({
        name: 'subaccount_canvas_permissions',
        ok: true,
        detail: `createEnabled=${cpg.createEnabled === true} editAllEnabled=${cpg.editAllEnabled === true} groups=${Object.keys(cpg.permissions || {}).length}`,
      });
    } catch (error) {
      checks.push({ name: 'subaccount_canvas_permissions', ok: false, detail: `读取子账号权限失败：${error?.message || error}` });
    }
  }

  checks.push({ name: 'canvas_root', ok: true, detail: ctx.deps.getCanvasRoot() });
  if (!clients) hints.push('未登录或 API 不可达：先解决登录后再调用 read/list');
  if (!cfg.writeEnabled) hints.push('写入被开关关闭（canvas.writeEnabled=false）：只读可用；要写入请在配置里开启');
  hints.push('写路径：实时优先（delivery=realtime live=true flushed=true）；实时被租户关闭或显式 allowRestFallback=true 时才走 REST');
  hints.push('尚未接入：整墙缩略图（C-07）、自动重抽（G-16）、cancel（G-17）、裁剪/手绘编辑、导演台/720交互查看器（纯 UI 交互）；跨项目整画布复制暂只支持同项目组快速复制');
  const okAll = checks.filter((c) => !['realtime_implemented'].includes(c.name)).every((c) => c.ok !== false);
  return { ok: okAll, checks, hints };
}
