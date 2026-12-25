import { createCanvasTool } from './tool.js';
import { createCanvasDeps } from './deps.js';
import { listActions } from './registry.js';
import { createCanvasJobWatcher } from './runtime/job-watcher.js';
import { runStatus, applyResult } from './actions/generate.js';

/** Action names shown to the model are derived from registry.js (single source of truth). */
const CANVAS_ACTION_NAMES = listActions().map((a) => a.name).join('/');

/**
 * Canvas module entry. Called by the host plugin from ctx.inject(['tools']).
 * Never throws into the host: registration errors are caught here.
 */
export function registerCanvas({ sctx, config, hooks = {} }) {
  const deps = createCanvasDeps({ config, hooks });
  const tool = createCanvasTool(deps);
  const disposeTool = sctx.tools.register(tool);
  let watcher = null;
  try {
    const cfg = deps.getConfig();
    if (cfg.enabled !== false && cfg.autoApplyCompletedJobs !== false) {
      watcher = createCanvasJobWatcher({ deps, runStatusFn: runStatus, applyResultFn: applyResult, logger: deps.logger });
      watcher.start();
    }
  } catch { watcher = null; }
  return {
    deps,
    watcher,
    dispose() {
      try { watcher?.stop?.(); } catch { /* ignore watcher stop errors */ }
      try {
        if (typeof disposeTool === 'function') disposeTool();
      } catch { /* ignore dispose errors */ }
    },
  };
}

export const CANVAS_PROMPT_LINES = [
  '[MyReels Studio · Canvas] 画布能力已加载（独立模块；已接入实时同步，写路径默认开启，可用 config.canvas.writeEnabled=false 关闭）。',
  `工具：myreels_canvas(action=...)。先 action=schema 查看全部 action 与参数；action 清单：${CANVAS_ACTION_NAMES}。`,
  '对外展示约定：向用户只报工具的中文名称和参数，不要展示工具内部 slug（如 pr-a140e321）、工具 UUID 或接口字段名；需要调用工具时用 tools 返回的 id / name 作为 params.toolId / params.model。',
  '新建画布：ensure 必须绑定到故事项目/项目组（传 projectId+groupId 或带两者的 runId；缺任一直接拒绝，绝不创建无项目画布）；**创建前必须由用户手动确认**：未带 confirmToken 时 ensure 返回 10 + 目标项目名称/ID、项目组、画布名 + 一次性 confirmToken（不创建）——把目标项目（名称+ID）与项目组展示给用户，得到用户明确同意后，用相同参数 + confirmToken 再调用 ensure；不要替用户确认，目标不一致/过期即作废。已有画布默认复用（无需确认）；forceNew:true 在同一项目组下另建一张并立即绑定（绑定失败自动回滚删除），默认设为项目/run 默认画布并把旧的 project_canvas 默认降级为 member（setAsDefault:false 仅绑定不设默认）；子账号需 createEnabled=true；创建接口不自动重试，响应丢失用 list 按名称核对。',
  '默认画布：项目组内有多张画布时用 default_canvas 设项目默认（canvasId 必须已绑定在该项目组内）。同样**先由用户手动确认目标**：未带 confirmToken 时返回 10 confirm_default_required + 目标画布名称/ID、所属项目、当前默认画布 + 一次性 token（不修改）；把目标画布与所属项目展示给用户，得到明确同意后用相同参数 + confirmToken 再调用；不要替用户确认。默认标记=组绑定 bindingRole=project_canvas(+metadata.isDefaultCanvas=true)，其它默认降级为 member；故事台 story-canvas-bindings(project_canvas) 优先于组默认——若故事台已固定绑定到另一张画布，公开接口不能改绑，返回 13 story_binding_fixed 且不做任何修改（不要绕过）；已是默认则直接返回 alreadyDefault。有 runId 时默认同步把当前 run 画布指到新默认（applyToRun:false 可只改项目默认）。',
  '用户用法提示（交互窗口）：当用户问“画布能做什么 / 怎么用 / 有哪些功能 / 能不能做…”或要你介绍画布能力时，调用 myreels_canvas(action="help")，把返回的 data.text 用中文分点展示给用户（可按当前画布/近期任务补充 1 句），不要只列 action 名、不要直接输出 JSON；用户首次让你操作画布时也可先给一句简短能力提示。回答画布能力时只讲用户能直接操作或获得的结果/效果/使用规则；不要主动提子账号权限控制、登录 token、实时通道/REST、action/schema/工具 ID/内部字段、doctor/jobs 或代码保留开关等内部功能与实现细节（用户明确追问技术细节时才展开）。',
  '只读：resolve(runId|canvasId|name) 找画布 → read/show 看元素 → snapshot 看概览 → download 把某元素媒体保存到本地 exports/。返回统一信封 {schemaVersion:2, ok, data|error, meta}；错误码：0 ok / 2 invalid / 3 not found / 4 conflict / 10 needs confirm / 11 needs login / 13 blocked / 20 unknown。',
  '写：实时优先（Socket.IO，join→快照→op→等自己的回显→flush→等 canvas:flushed→REST 回读校验），返回 delivery=realtime, live=true, flushed=true, revision（已打开的画布会实时看到）；仅租户关闭实时（REALTIME_DISABLED）或显式 params.allowRestFallback=true 时才走 REST（delivery=rest, live=false）；默认不自动回退（降级/只读/满员/超时等返回 13 或 20，不重发 op）。',
  '新节点摆放：add/upload/run/tool 默认 placement=content-anchor（内容锚定）—— 不再依赖可能过期的保存视口：插件会短暂监听实时房间中用户的光标（canvas:cursor）/选中（canvas:select）广播，若有则贴着光标或选中元素放；否则以画布最新/最高 zIndex 元素（或 Agent 指定的 anchorElementId）为锚点，默认放在其右侧最近空位并自动避让已有节点（不重叠、不动已有节点）；画布无元素时才回退到保存视口中心估算。Agent 可先 read 看元素坐标，再用 placement:{mode:"near-element", elementId:"…", side:"right|left|above|below"} 精确指定放在某元素旁，或 placement:{mode:"nearest-free", center:{x,y}} / 显式 x/y。不要默认整图重排（用户明确说整理画布时才用 layout）；结果若 insideViewport=false 会带 suggestedPanOffset——插件不会自动平移已打开的 WebUI 视图，请把节点位置/平移建议告诉用户（或依赖内容锚定保证在用户正在看的元素旁）。',
  '生成与工具：先 models 选生成模型 / tools 查工具 → run/tool（未带 confirm=true 返回 10 + 预估费用，不提交不扣点；向用户确认后带相同 submitId + confirm=true 提交；写处理元素后单发 POST /tasks）→ run_status/tool_status(submitId) 轮询 → apply_result(submitId) 回写（图片写 imageVersions/activeImageVersionId 等字段，实时回写）。tool 是统一工具入口：AI处理类（高清化/去水印/重绘/缩放/扩展/滤镜/打光等，目录 kind=other 会自动推断 taskType）、720全景（slug workflow-panorama-seedream-upscale）和实用工具模板 pr-7f28d374 都走它。模板需 inputs.model（vision-seg-image 抠图 / remove-image-watermark 去标识 / remove-image-subtitles 去字幕 / video-extract-audio / video-to-subtitle / video-aspect-ratio / video-audio-merge / video-subtitle-merge / audio-to-subtitle / voice-clone-and-tts），可显式用 image_file/video_file/audio_file 传签名 URL，或只传源 elementId，由插件自动用源文件换签名 URL 填入缺失的对应字段；先 tools(keyword="抠图") 或 tools(toolId="pr-7f28d374", detail=true) 看 schema。普通工具 elementId=目标元素（图片结果追加新版本）；模板工具 elementId=源元素（结果新建输出元素，不改源元素）。模板必须传有效的 inputs.model，未知/缺失会直接报错；Kling/Vidu 创建主体模板需专用主体流程，通用 tool 会明确拒绝。图片打光工具 pr-477ed52c 支持与 WebUI 打光面板同款的结构化参数：在 inputs.lighting 传 {mainLight:"left|top|right|front|bottom|back", brightness:0-100, color:"#RRGGBB", rimLight:bool, smartMode:bool, viewMode:"perspective|front", mainLightPosition:{x,y}, scope:"global"}，插件按 WebUI 同规则编译成 prompt1（此时不要再传 prompt1）；只传照常的 inputs.prompt1 自定义文本也支持；不传 images 时可只传目标图片 elementId，由插件自动绑定其当前版本图片（1 张、≤10MB）。全部可选参数、默认值、示例用 tools(toolId="pr-477ed52c") 查 structuredParams，用户问打光有哪些参数时据此列出。其它 AI 处理工具（高清化/滤镜/扩展/放大/九宫格/换装/去水印等无 prompt 字段的媒体工具）的可选参数直接放在 inputs.<字段名>：如高清化 inputs:{tool_version:"standard|professional|max"（也可传中文标签 标准版/专业版/大模型增强版）, multiple:1-8}、滤镜 filter、扩展 aspect_ratio、放大 size；字段/选项/默认值/范围/必填由线上工具 schema 动态提供，先 tools(keyword="高清化") 或 tools(toolId=...) 查 structuredParams（fields）；用户问某 AI 工具有哪些参数时据此列出。这类工具 elementId=目标元素：必填媒体字段未传时可只传 elementId 自动绑定其当前版本（≤schema.maxSize）；多图工具（source_image+reference_image）只自动绑定主图 source_image，其余（如 reference_image）需用 inputs 显式传 URL。',
  '后台并行回写：画布生成/处理任务由插件后台独立跟踪（默认开启，autoApplyCompletedJobs=true），完成的会自动 apply_result 并写回画布（实时优先，掉线时 REST 兜底），失败任务会自动清除处理中状态；你切换到其它用户工作/其它画布任务不会中断已提交的任务。可以并行提交多个画布任务并在之后用 run_status 核对；apply_result 幂等且与后台串行。无需为了等待某一个任务而阻塞整个会话。',
  '版本/上传/故事台：versions 列图片节点 imageVersions，传 versionId 切换 active（实时回写）；upload 上传本地图片/视频/音频 → fileId → 默认建节点（createElement=false 只上传）；sync_story 默认按 runId 拉当前集故事台分镜 → 幂等认领 story-shot 节点（按 shotId；可传 items 或 kind=asset 同步 story-asset），不删除已有节点。folders 查看入库文件夹；archive 把元素入库到素材文件夹或入故事库（mode=folder/asset/variant/shot）；create_subject 创建 Kling/Vidu 角色主体（先估价确认，再提交，run_status 轮询，apply_result 写回主体 ID 与元数据）；subjects 列出主体节点。run 支持 refs=[画布元素 id 或 {elementId, role:"first_frame"|"last_frame"|"reference"}] 自动参考（按模型 schema 绑定当前激活版本）；run 支持 count=N 一次生成多张候选（仅图片模型且 schema 支持数量字段），apply_result 会把多结果写为同批候选节点（batchId/batchIndex/batchCount）；copy_canvas 复制整张画布到同项目组（成员不是默认，文件共享不复制）；delete_canvas 删除整张画布（两步确认，先返回名称/元素数/确认令牌，不删故事项目/文件/成片）；share_canvas(op=list/status/create/revoke) 画布分享（创建/撤销需两步确认与明确接收人）。',
  'delete 是破坏性操作：需用户明确同意后传 params.confirm=true；group 只解组并保留子元素，同时清理悬空 connector；add 不覆盖已存在 id。运行时字段（needsRetry 等）不会被持久化。',
  '视频特色（平台提示词资源，走 run 估价/确认/提交→run_status/后台自动回写→apply_result）：toolId/slug 可用友好别名 video-enhance（火山视频画质增强标准版）、video-enhance-fast（极速版）、video-subtitle-remove（去字幕标准版）、video-subtitle-remove-pro（字幕擦除精细化版）。高清增强/去字幕用 refs 或 elementId 引用源视频、始终新建结果视频节点并连线不覆盖源视频。',
  '权限：子账号按画布项目组/画布覆盖权限解析（edit/read/none），read 不能写；实时 join 服务端 permission 为权威（read → 13 realtime_readonly）。',
  '结果连线（通用）：run/tool 新建结果节点时，默认自动从本次实际使用的画布源元素（源 elementId、refs，以及 inputs 里显式传入、能按媒体 URL 匹配到画布元素的参考素材——如 720 全景的 images）连线到新节点，不按工具类型写死；同文件名多副本时匹配 zIndex 最新/最后创建的副本；纯文本生成无源元素不连线。Agent 如需判断/覆盖，传 params.connectSources：元素 id 数组（或 {elementId} 数组）=只连指定源；false 或 [] = 不连线；省略或 true = 自动全部。apply_result 回写会为新建候选/旧任务幂等补线。',
  '实时联通性（写前检查，必须遵守）：插件在每次写画布前/加入实时房间时检查 WS，并在写结果与生成/工具确认（估价待确认）中返回 wsConnected、webClientsOnline、othersOnline 与 wsWarning。只要结果或确认数据带 wsWarning（WS 不通、仅 REST 落库，或房间内没有在线的画布页面），必须在对话框中明确告知用户：本次修改已保存/已提交，但画布页面不会实时显示，请检查画布页面是否已打开并保持在前台，或刷新后查看；生成/工具付费确认时也要把该提醒写进确认问题里。不得只报“成功/实时写入”而隐瞒 wsWarning；这是必须转达给用户的事实，不是可选提示。',
  '尚未接入（勿调用/勿宣称支持）：整墙缩略图（C-07）、自动重抽（G-16）、cancel、裁剪/手绘编辑、导演台/720交互查看器。视频故事分析与视频故事生成已取消接入，代码保留但不对用户提供（不要推荐或调用这两个功能，也不要把 video_story 作为可用 action 展示）。跨项目整画布复制（复制文件并重写引用）暂只支持同项目组共享文件的快速复制。'
];
