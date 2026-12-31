# MyReels Studio

MyReels Studio 是用于 DeepSeek Harness 的短剧制作插件，把剧本分析、角色与场景资产、分镜视频和整集成片串联到一个工作区，由会话里的 agent 驱动执行。插件通过 MyReels 账号授权登录。

## 环境要求

- DeepSeek Harness Desktop
- 可用的 MyReels 账号
- 本地已安装 `ffmpeg`（视频拼接/转码需要）

## 安装

npm 包（推荐，走 npm 镜像，安装更稳定）：`@myreels/myreels-studio`

推荐直接对 agent 说：

> 安装 `@myreels/myreels-studio` 这个 DSH 插件

也可以在 DSH 的「插件管理 → 添加插件」中填写包名 `@myreels/myreels-studio`，或在会话中执行：

```text
plugin_manager install_bundle target = @myreels/myreels-studio
```

命令行方式（`dsh web` 或指定 profile）：

```bash
dsh plugin --profile web add @myreels/myreels-studio
```

仓库地址（公开，备用来源）：`https://github.com/myreelsai/myreels-studio`

如果网络无法访问 npm，也可以安装 GitHub 仓库：

```text
plugin_manager install_bundle target = https://github.com/myreelsai/myreels-studio
```

注意不要只填 `myreels-studio`：这是仓库名，npm 包名带 scope，是 `@myreels/myreels-studio`。

如果网络安装提示 `connection to github.com timed out`，可以改用本地安装：

```bash
git clone https://github.com/myreelsai/myreels-studio.git
cd myreels-studio
```

然后对 agent 说「把 `<本地 clone 路径>` 安装成 DSH 插件」，或执行：

```text
plugin_manager install_bundle target = <本地 myreels-studio 目录>
```

已有旧版 `@local/myreels-studio` 时，先 `remove_bundle` 再安装新版（`@myreels/myreels-studio`）。如果报 `ERR_PNPM_EPERM rename ...`，说明旧插件仍被 DSH 占用：先卸载旧插件并重启 DSH，再重新安装。安装后刷新 DSH，左侧栏会出现 **MyReels Studio**（胶片图标）。

### 更新

推荐对 agent 说「帮我升级一下 myreels studio 插件」，会调用 `myreels_upgrade`：

- **本地 Git 克隆**：在 `main` 分支执行 `git pull --ff-only`，成功后热重载；有未提交的已跟踪修改、不在 `main` 分支或 origin 不是官方仓库时不会强拉，并返回原因。
- **GitHub 网络安装**：自动卸载并按官方 GitHub 地址重新安装。

升级后建议重启一次 DSH 确认完全生效。`myreels_upgrade` 自 0.1.48 起内置；更早版本需先手动更新到 0.1.48 一次。

手动更新：`git pull` 后重启 DSH；如果改了 `package.json` 依赖，则重新卸载并安装。详细步骤见 [INSTALL.md](INSTALL.md)。

## 推荐搭配的 DSH 插件

不是必需依赖，但配合使用会更方便：

- **上下文洞察**（`dsh-context`）：看清会话上下文构成，长剧本、多集时尽早发现上下文吃紧。
- **记忆系统**（`dsh-mnemon`）：保存项目约定和你的偏好，换会话不用重新交代画风、比例等设置。

安装同样可以对 agent 说：「安装 dsh-context 和 dsh-mnemon 这两个 DSH 插件」。

## 快速上手

1. 打开左侧 **MyReels Studio** 面板；未登录时点「重新登录」，在 MyReels 窗口完成登录。
2. 在会话里把剧本贴给 agent 或给出文件路径，例如「用 MyReels Studio 把这份剧本做成短剧，共 3 集」。agent 会创建项目。
3. 在项目行右侧点「项目设置」，选择画风、画幅、预算等并保存。保存后 agent 才能提交分析。
4. 在会话里让 agent 按「剧本分析 → 资产图 → 分镜视频 → 成片」推进；面板会同步显示当前阶段与进度。

### 接入已有故事台项目

如果项目已经在 MyReels WebUI 故事台里，不需要重新创建或重新分析，直接接入即可。

在会话里说「列出我的 MyReels 故事项目」，或直接让 agent 接入某一集：

```text
myreels_project_open projectTitle="示例短剧" episodeNo=4
```

也可以用 `projectId` 代替 `projectTitle`。`project_open` 一次只接入一集，不会自动接入整部剧；不传 `episodeNo` 时会选最后一条已完成分析的集，如果没有则选最后一集。

接入后会返回 `runId`，项目会出现在左侧任务列表，不会复制或重建 WebUI 项目；同一项目、同一集默认复用已有 run。要接入全部集，直接对 agent 说清楚集范围，由 agent 按 `project_open list=true` 返回的 `EPx` 列表逐集接入即可。

接入后建议先用 `myreels_snapshot` 查看状态，并在「项目设置」确认画风、画幅、预算和模板已保存，再继续生成。

## 任务列表与面板

任务列表读取的是本地 run 注册表，不是 WebUI 的全部故事项目：

- **会显示**：插件创建或通过 `project_open` 接入的项目。
- **不会显示**：只在 WebUI 中存在、尚未接入插件的项目；可先用 `project_open list` 查看并接入。
- WebUI 删除项目、账号失去权限或接口返回 404 时默认隐藏；本地 run 文件和产物仍保留，可用 `myreels_runs(includeDeleted=true)` 查看本地历史。网络错误或后端 5xx 不会隐藏。
- 任务列表面板主体是只读视图；会写数据的仅限明确入口：项目设置保存、删除本机任务、登录授权/退出登录、站点切换、自主优化开关，以及「资产预览」里的音色生成/上传/绑定/解绑。生成操作都在会话里交给 agent。

### 预览与报告

- 项目行右侧的「资产预览」包含三个页签：**资产**（参考图、音色、候选快照，候选默认显示最近 12 张并可切回）、**分镜**（逐镜视频）、**成片**（只显示 MyReels 本地命名的 `epNN.mp4` / `epNN.nosub.mp4`，不显示剪映等剪辑文件；显示原视频首帧，点击首帧上的「播放」由本地默认播放器打开原画质文件，路径见卡片）。推荐音色试听、绑定/生成/上传音色都在这里完成；音色样本长 5~10 秒（约 30 个有效字，超过 10 秒自动裁剪，不足 5 秒会提示重试或换音色）。
- `myreels_preview` 生成的本地 HTML 可在 DSH 文档预览里直接查看图片和成片首帧；点击首帧上的「播放」由系统默认播放器打开原画质文件。查看原图、分镜视频或管理音色请走「资产预览」。
- 点击项目行可查看任务详情、下一步建议和成片路径；`myreels_report` 会生成 Markdown 报告，详情卡里有「查看报告」入口。

## 主要能力

### 剧本与项目

- 剧本格式识别与校验、按集拆分、批量提交分析
- 项目设置、画风、画幅、比例和预算确认
- 剧本优化前后的剧情保真检查

**剧本分析模式**

| 值 | 模式 | 含义 |
| --- | --- | --- |
| 0 | 普通本 | 完整自动分析 |
| 1 | 导演本（直通） | 导演正文基本原样作为分镜 |
| 2 | 导演本（编译） | 锁定导演本镜头结构，由模型补全为标准视频提示词 |

导演本默认使用编译模式，只有明确选择直通时才使用直通。设置页、`run_start` 和剧本检查使用同一套 0/1/2 取值。

### 资产

- 角色、场景、物品、生物资产及变体
- 参考图、提示词审查、修复和一致性检查

### 分镜与视频

- 分镜清单、时长与台词检查
- 逐镜生成与失败重试
- 视频模型、时长和预算约束
- 参考图、变体连续性和镜头合同检查
- 批量生成默认并行数：资产图片 50、分镜视频 20（滚动池并发补位）
- 分镜视频只负责生成：默认不做生成后抽帧验收、确认或重抽/抽卡；保留手动 `myreels_video_check` 抽帧检查能力，仅在用户明确要求时执行并把帧图/联系表返回给 Agent 查看
- 多集流水线：`myreels_run_advance(stage="assets"|"shots", submitOnly=true)` 非阻塞提交后立即返回，可继续推进同一会话本剧其它集；再次调用同一 runId 续查/收尾/补位（默认阻塞模式与 `wait=true` 保持兼容）
- 跨会话全局并发保护：`globalImageParallelism`（默认 100）、`globalVideoParallelism`（默认 40）限制同一插件进程内多会话总并发并按活跃会话公平分配；不修改项目自身的 `imageParallelism`/`videoParallelism` 设置，<=0 关闭
- 本地媒体异步化：渲染/成片 ffmpeg 改为异步 `spawn`，逐镜归一化/ASR 受限并行；全局本地 ffmpeg 默认 3、ASR 默认 2（`MYREELS_LOCAL_FFMPEG_CONCURRENCY` / `MYREELS_LOCAL_ASR_CONCURRENCY` 可调），避免一个会话阻塞其他会话
- 技术 QC 默认关闭：`myreels_render(qc=true)` 才执行黑帧/冻结/时长全量检查；视觉抽帧验收 `myreels_video_check` 仍只在用户明确要求时调用
- 分镜提示词批量导出/导入（`myreels_prompt_export` / `myreels_prompt_import`）：可一次导出多集为 TXT + 同名清单，头部带当前视频模型硬限制（提示词/参考图/单段时长）与逐镜参考图/超长诊断；优化后先预检再写回故事台。导入会规范并补回参考图标签，按画面保守补绑唯一可确定的有图资产（台词/音效/画外音不触发），未解析/缺图/歧义标签和模型硬约束超限按分镜拦截，默认拦截改台词与导出后被并发修改的分镜；换绑角色/场景有效变体时给确认警告；生成前检查照常保留

### 画布操作

- 查看、添加、移动、复制、连线、分组和整理画布节点
- 上传本地图片/视频/音频，下载节点素材，查看与切换图片版本
- 生成图片、视频、音频并自动写回画布，多个任务可并行处理
- 图片/视频处理：高清化、抠图、去水印、重绘、缩放、扩图、滤镜、打光、720 全景、视频高清增强、视频去字幕等
- 生成或处理的结果自动放在来源素材旁并连线，不覆盖原素材；多个画布任务完成或失败后会自动更新状态
- 同步故事台的分镜与资产到画布，支持画布复制、分享和删除
- 生成、处理、删除、分享等操作会先确认费用或目标后再执行；直接说「画布能做什么」即可查看完整用法

### 成片与字幕

- **剪剧/剪辑默认流程**：默认的“生成→成片”流程不变：用户只说生成、继续推进、出成片、正式成片、收尾或完成这一集时，仍按 MyReels 原流程用 `myreels_finish(final=true)` / FFmpeg 直接出正式成片。只有用户明确说出「帮我剪剧」「剪辑第 X 集」「精剪」「接入剪映」「在剪映里修一下」等后期剪辑要求时，才默认切换到剪映专业版流程（除非用户当次明确要求其他软件、其他做法或直接出片）：MyReels 只负责查询项目/分镜/素材/历史候选；先核对项目、集号、剪映版本、活动时间线、素材路径和磁盘空间，以用户指定的最新精修草稿为底且不覆盖原稿；保持镜头、对白字幕、首登场名牌、拟音、BGM 分轨可编辑，保留草稿与引用素材并另存版本；保持剧情台词与镜头连续性，优先直切，不擅加片头/闪白/震动/金粉/暗角/黑场淡入；字幕逐句语义断句最多两行，人物第一次明确露脸或新身份揭示时加简洁名牌，不提前剧透；字幕默认位置建议：竖屏 9:16 放底部偏上安全区（底边距底约 25%–32%，1080×1920 约 480–610px，默认约 30%–31%），横屏 16:9 放底部安全区（底边距底约 8%–12%，1920×1080 约 85–130px，默认约 10%），避免贴底被平台 UI 或人物遮挡，用户当次指定优先，剪映草稿同样按画布换算；先研究配乐节奏再分段选曲，音乐在对白前让位，拟音贴动作，不擅自重新生成或扣点；本流程内正式成片必须由剪映原生导出（默认 1080P/30fps/MP4，保留项目画幅），FFmpeg 只做技术检测，剪辑完成后最终回复必须明确给出成片保存位置（完整绝对路径和文件名，不能只说已完成/已导出/已保存），同时给草稿名和路径、批量逐集清单及未解决时间码；默认 FFmpeg 出片同样遵守。仅查询、分析、生成资产/分镜而不要求后期剪辑时，仍按对应生成流程处理。
- 产物根默认 `<工作区>/myreels-runs`（下称 `<root>`），可用 `myreels_storage get/set` 查看或修改（`workspaceDir` / `runsRoot`）。
- `myreels_finish` 默认只写出预览版 `<root>/<剧名>/素材/epNN/epNN.preview.mp4`；需要正式成片/收尾时直接传 `final=true`，输出 `<root>/<剧名>/成片/epNN.mp4`（同时生成 `epNN.nosub.mp4`，旧版自动归档到 `history/`）。`myreels_render` 在缺分镜时只输出 `epNN.partial.mp4`，不会覆盖正式成片。
- 插件会把该集分镜视频按顺序拼接、统一画幅并烧录字幕；字幕文字与台词逐字一致（语音识别只用于对时）；断句由 Agent 写入 `epNN.subtitle-plan.json` 决定，自动适配横屏、竖屏和方屏。
- 素材目录 `<root>/<剧名>/素材/epNN/` 下还会生成 `edit-package/epNN.srt`、`epNN.review.md`、`epNN.repair.json`、`report.md`；可按清单在剪映中精修并另存版本。只有通过 `myreels_finish(final=true)` 重新出片时，插件才会把旧成片归档到 `history/`；在剪映中手动覆盖 `成片/epNN.mp4` 不会触发插件归档。
- `myreels_render` 可单独把分镜视频拼接为整集 mp4（默认统一为 1080x1920 / 30fps），不写正式成片。

## 登录与站点

- 用 MyReels 账号授权登录，不需要填写账号密码或开发者令牌；登录凭据只保存在本机，不要提交到仓库或环境变量文件。
- 扫码登录如果停在成功页，改用「在浏览器中打开」完成。
- 「退出登录」只清除插件登录态，不删除项目或文件。

站点默认 `tv`（中国站），也可以切换到 `ai`：

| site | API | 登录页 | 媒体 |
| --- | --- | --- | --- |
| `tv` | api.myreels.tv | myreels.tv | image.myreels.tv |
| `ai` | api.myreels.ai | myreels.ai | image.myreels.ai |

切换方式：面板右上角的下拉框（推荐），或修改 `cordis.patch.yml` 的 `site`。切换后本地登录态会清除，需要重新登录；旧 run 仍指向原站点，接口会 404，但本地文件不会丢失，两个站点的数据不互通、不会自动迁移。

## 开发

```bash
npm test
```

测试覆盖剧本、提示词、状态、HTTP、媒体、参考图和资产审查等模块。

## 许可

项目代码版权归项目所有者所有。使用、复制或再分发前请遵循仓库中的许可说明。
