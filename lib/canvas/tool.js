import { defineTool } from '@deepseek-ai/dsh-tools';
import { getAction, listActions } from './registry.js';
import { validateParams } from './core/validate.js';
import { CODES, canvasError } from './core/errors.js';
import { ok, fromError } from './core/envelope.js';
import { newInvocationId } from './core/ids.js';
import { normalizeActionArgs } from './core/invoke.js';
import { CANVAS_HANDLERS } from './handlers.js';
import { renderCanvasResult, sanitizeForOutput } from './core/render.js';
import { wsOutputFields } from './runtime/context.js';

const ACTION_NAMES = listActions().map((a) => a.name).join('/');

/**
 * DSH tool adapter: schema validation, envelope + meta, handler dispatch.
 * All business logic lives in actions/* and shared runtime/ (see handlers.js for the map).
 */
export function createCanvasTool(deps) {
  return defineTool({
    name: 'myreels_canvas',
    description:
      `操作 MyReels 画布（WebUI 同源平台 API）。用户问“画布能做什么/怎么用”时先调用 action=help 并把 data.text 展示给用户。可用 action：${ACTION_NAMES}。只读类可看画布/元素/快照/模型与工具目录/任务列表（jobs）→ 编辑类可改节点/连线/分组/排版/版本/上传/下载/故事台同步 → 生成类 run（估价→confirm→写元素→单发提交→轮询→回写）/tool。新节点（add/upload/run/tool）默认 placement=content-anchor：优先贴到用户实时光标/选中元素旁，否则贴到最新元素（或指定锚点）右侧最近空位并自动避让，不依赖可能过期的保存视口；Agent 可用 placement.near-element(elementId+side)、nearest-free(center) 或 x/y 指定位置；不会移动已有节点或自动平移视图。tool 为统一工具入口：目录 kind=other 的 AI处理工具（高清化/去水印/重绘/缩放/扩展/滤镜/打光等）自动推断 taskType；实用工具模板 pr-7f28d374 需 inputs.model（vision-seg-image 抠图 / remove-image-watermark / remove-image-subtitles / video-extract-audio / video-to-subtitle / video-aspect-ratio / video-audio-merge / video-subtitle-merge / audio-to-subtitle / voice-clone-and-tts）；只传源 elementId 时自动用源文件签名 URL 填入缺失的 image_file/video_file/audio_file；inputs.model 缺失/未知直接报错；模板传 elementId=源元素，新建输出元素不改源元素；Kling/Vidu 创建主体模板（element_name）会明确拒绝；图片打光工具 pr-477ed52c 支持 WebUI 同款结构化参数 inputs.lighting（mainLight / brightness / color / rimLight / smartMode / viewMode / mainLightPosition / scope，由插件编译成 prompt1，不要同时传 prompt1），不传 images 时可只传目标 elementId 自动绑定当前版本图片（1 张、≤10MB）；全部可选参数/默认值/示例见 tools(toolId="pr-477ed52c") 的 structuredParams，用户问打光参数时据此列出；其它 AI 处理工具（高清化/滤镜/扩展/放大/九宫格/换装/去水印等）的可选参数直接放在 inputs.<字段名>（如高清化 tool_version:"standard|professional|max" 或中文标签、multiple:1-8；滤镜 filter；扩展 aspect_ratio；放大 size），字段/选项/默认值/范围来自平台 schema，先 tools(keyword="高清化") 或 tools(toolId=..., detail=true) 查 structuredParams 并据此回答用户；这类工具 elementId=目标元素，必填媒体字段未传时只传 elementId 可自动绑定当前版本（≤schema.maxSize；多图工具只绑主图，其余显式传 URL）；先 tools(keyword/ toolId, detail=true) 查 schema。写操作实时优先（Socket.IO，delivery=realtime live=true flushed=true，已打开画布实时可见），仅 REALTIME_DISABLED 或显式 allowRestFallback=true 才走 REST；ensure/default_canvas 走平台 REST 且创建/切换前需用户手动确认；可用 config.canvas.writeEnabled=false 关闭写入。先 action=schema 查看参数；结果统一为信封 {schemaVersion, ok, data | error, meta}。`,
    parameters: {
      action: { type: 'string', description: 'action 名称（默认 schema）；先用 schema 查可用 action 与参数' },
      runId: { type: 'string', description: '已接入的 runId（用于关联 canvasProjectId/项目组与归属校验）' },
      canvasId: { type: 'number', description: '画布项目 id（与 runId 二选一）' },
      projectId: { type: 'string', description: '故事项目 id（可选；会并入 params.projectId，ensure/default_canvas 等使用）' },
      elementId: { type: 'string', description: '元素 id（update/move/duplicate/delete/show 等可直接放顶层，等价 params.elementId）' },
      // dsh-tools' defineTool requires object schemas to declare additionalProperties explicitly
      params: { type: 'object', additionalProperties: true, description: 'action 参数对象；字段随 action 不同（见 action=schema）' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(args, value) {
        const action = String(args?.action || 'schema');
        return [{ type: 'text', text: renderCanvasResult(action, value) }];
      },
    },
    async execute(args, exec) {
      const invocationId = newInvocationId();
      const started = Date.now();
      const metaOf = () => ({ invocationId, durationMs: Date.now() - started });
      let ctx = null;
      try {
        const { action, params, runId, canvasId } = normalizeActionArgs(args);
        const descriptor = getAction(action);
        if (!descriptor) {
          throw canvasError(CODES.INVALID_INPUT, `未知 action：${action}`, {
            stage: 'validate',
            diagnostics: [{ detail: `可用 action：${listActions().map((a) => a.name).join(', ')}` }],
          });
        }
        const cfg = deps.getConfig();
        if (cfg.enabled === false) {
          throw canvasError(CODES.BLOCKED, '画布模块已关闭（canvas.enabled=false）', { stage: 'permission', reason: 'canvas_disabled' });
        }
        if (runId && !deps.assertRunVisible(runId)) {
          throw canvasError(CODES.BLOCKED, `run 不属于当前操作者，已拒绝访问：${runId}`, { stage: 'permission', reason: 'run_not_visible' });
        }
        validateParams(descriptor, params);
        ctx = {
          deps,
          action,
          invocationId,
          runId: runId || undefined,
          canvasId,
          runContext: runId ? deps.readRunContext(runId) : null,
          params,
        };
        const handler = CANVAS_HANDLERS[action];
        if (!handler) {
          throw canvasError(CODES.INTERNAL, `action ${action} 尚未实现`, { stage: 'validate' });
        }
        const data = await deps.withAgentContext(exec, () => handler(ctx));
        const wsFields = wsOutputFields(ctx);
        const payload = Object.keys(wsFields).length && data && typeof data === 'object'
          ? { ...data, ...wsFields }
          : data;
        return sanitizeForOutput(ok(payload, metaOf()));
      } catch (error) {
        const env = fromError(error, metaOf());
        const wsFields = ctx ? wsOutputFields(ctx) : {};
        if (Object.keys(wsFields).length) {
          env.data = { ...(env.data && typeof env.data === 'object' ? env.data : {}), ...wsFields };
        }
        return sanitizeForOutput(env);
      }
    },
  });
}
