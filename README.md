# MyReels Studio

MyReels Studio 是一个用于 DeepSeek Harness 的短剧制作插件。它把剧本分析、角色与场景资产、分镜视频和整集成片串联到一个工作区中，由会话里的 agent 驱动执行。

插件通过 MyReels 账号授权登录，不保存网页密码。

## 环境要求

- DeepSeek Harness Desktop
- 可用的 MyReels 账号
- 本地已安装 `ffmpeg`（视频拼接/转码需要）

## 安装

最新仓库地址：

```text
https://github.com/myreelsai/myreels-studio
```

### 方式一：DSH 网络安装

仓库已公开，可以直接使用 GitHub 地址安装。

在 DSH 的「插件管理 → 添加插件」中填写完整 GitHub 地址：

```text
https://github.com/myreelsai/myreels-studio
```

或在会话里执行：

```text
plugin_manager install_bundle target = https://github.com/myreelsai/myreels-studio
```

也可以直接对 agent 说：

> 从 `https://github.com/myreelsai/myreels-studio` 安装 MyReels Studio 插件

agent 会自己调用 `plugin_manager`，不需要你记工具参数。

注意不要只填：

```text
myreels-studio
```

这是仓库名，不是已发布的 npm 包名；DSH 按包名搜索时会找不到。

如果 DSH 提示：

```text
connection to github.com timed out
```

说明当前网络到 GitHub 不稳定，改用下面的本地安装方式。

### 方式二：克隆后安装

```bash
git clone https://github.com/myreelsai/myreels-studio.git
cd myreels-studio
```

克隆后可以直接在 DSH 会话里对 agent 说：

> 把 `D:\plugins\myreels-studio` 这个目录安装成 DSH 插件

（把路径换成你自己的 clone 位置，用本机绝对路径。）agent 会自动调用 `plugin_manager` 完成安装，你不用记工具名和参数。

也可以自己执行：

```text
plugin_manager install_bundle target = D:\plugins\myreels-studio
```

仓库已公开，可以直接 clone，不需要 GitHub 登录或 token。

### 已安装旧版本

先卸载旧版，再安装 GitHub 版本：

```text
plugin_manager remove_bundle target = @local/myreels-studio
```

如果安装时报：

```text
ERR_PNPM_EPERM rename ... node_modules\@local\myreels-studio
```

这是旧插件仍被 DSH 占用，不是 GitHub 权限问题。先卸载旧插件并重启 DSH，再重新安装。

安装后刷新 DSH 页面，左侧栏顶部会出现 **MyReels Studio**（胶片图标）。

### 更新

推荐直接对 agent 说：

```text
帮我升级一下 myreels studio 插件
```

agent 会调用 `myreels_upgrade`：

- **本地 Git 克隆**（DSH 链接/ junction 到 clone）：在 `main` 分支执行 `git pull --ff-only`，成功后通过 DSH HMR 自动热重载插件；**版本升级后仍建议重启一次 DSH**，确保新版本完全生效。本地有未提交修改、不在 `main` 分支或 origin 不是官方仓库时不会强行拉取，会返回原因。
- **GitHub 网络安装**（profile 里的独立拷贝，没有 `.git`）：工具返回 DSH `plugin_manager` 的重装步骤（`remove_bundle` → `install_bundle` 官方 GitHub 地址），agent 会自动依次执行；安装完成后 DSH 会热应用新版；为保险起见，版本升级后仍建议重启 DSH 确认完全生效。

手动更新：

```bash
cd myreels-studio
git pull
```

- 只改 `lib/` 或 `client.js`：更新后重启 DSH
- 改了 `package.json` 依赖：重新卸载并安装

```text
plugin_manager remove_bundle target = @local/myreels-studio
plugin_manager install_bundle target = <本地 myreels-studio 目录>
```

> 注：`myreels_upgrade` 一键升级从 0.1.48 起内置；0.1.47 及更早版本仍需先按上面的手动方式更新到 0.1.48 一次。之后即可只用一句话升级。DSH Desktop 的 HMR 重载需要 profile 正常启用 `hmr`；**版本升级后仍建议重启 DSH 确认完全生效**；Headless / SDK 等未启用 HMR 的环境会返回需要重启的提示。

详细步骤见 [INSTALL.md](INSTALL.md)。

## 推荐搭配的 DSH 插件

下面两个不是必需依赖，但配合使用会省不少事：

- **上下文洞察**（`dsh-context`）：看清会话的上下文由什么构成、怎么增长。剧本长、集数多时能及早发现上下文吃紧，避免关键设定在中途被压缩掉。
- **记忆系统**（`dsh-mnemon`）：给智能体加一层可复用的记忆，把项目约定和你的偏好留下来，换会话不用重新交代画风、比例这些设定。

安装同样一句话交给 agent 即可：

> 安装 dsh-context 和 dsh-mnemon 这两个 DSH 插件

## 快速上手

1. **认识入口**：刷新后左侧栏顶部出现 **MyReels Studio**，点开是「MyReels Studio 任务」面板，按剧分组列出本机已接入、且后端项目仍可访问的 run（任务）。
2. **先登录**：未登录时面板右上角有「重新登录」，点它会弹出「登录 MyReels」窗口，在窗口里完成登录。成功后窗口自动关闭，面板显示账号和点数。
3. **把剧本交给 agent**：在会话里说「用 MyReels Studio 把这份剧本做成短剧，共 3 集」，并把剧本贴进来或给出文件路径。agent 会创建项目，面板里随即出现对应的分组和 run。
4. **统一做项目设置**：在剧名那一行右侧点「项目设置」，选画风、画幅、预算等并保存。这一步不要靠对话逐项确认，保存后 agent 才能提交分析。
5. **往下推进**：剧本分析 → 资产图 → 分镜视频 → 整集成片，每一步都在会话里让 agent 继续；面板同步显示当前阶段与进度。

### 接入已有故事台项目

如果项目已经在 MyReels WebUI 故事台里，不需要重新建项目和重新分析，直接接入即可。

**第一步：列出可接入项目**

在 DSH 会话里说：

> 列出我的 MyReels 故事项目

agent 会调用：

```text
myreels_project_open list=true
```

返回的是当前 MyReels 账号下、后端仍可访问的故事项目。只在 WebUI 存在、还没接入插件的项目，会出现在这个列表里，但不会直接出现在左侧任务列表。

**第二步：接入某一集**

注意：`project_open` 一次只接入**一集**，不会自动把整部剧的所有集都接进来。

不传 `episodeNo` 时，当前实现会自动选：

```text
最后一条已完成分析的集
→ 如果没有已完成分析的集，则选最后一集
```

不是自动接入全部集。

在会话里说，例如：

> 把《示例短剧》第 4 集接入 MyReels Studio

agent 会调用：

```text
myreels_project_open projectTitle="示例短剧" episodeNo=4
```

也可以直接用 `projectId`：

```text
myreels_project_open projectId=00000000-0000-4000-8000-000000000004 episodeNo=4
```

接入后会返回一个 `runId`，并且：

- 左侧任务列表出现该剧和对应集
- 不会复制或重建 WebUI 项目
- 同一项目、同一集默认复用已有 run，不会重复创建
- 之后可以正常使用 `myreels_snapshot`、`myreels_preflight`、`myreels_asset_audit`、`myreels_run_advance`、`myreels_render` 等工具

**第三步：接入全部集**

如果要接入整部剧，需要明确告诉 agent：

> 把《示例短剧》第 1 集到第 4 集全部接入 MyReels Studio

`project_open` 没有“整部剧一键接入”参数，agent 需要按集逐个调用：

```text
myreels_project_open projectTitle="示例短剧" episodeNo=1
myreels_project_open projectTitle="示例短剧" episodeNo=2
myreels_project_open projectTitle="示例短剧" episodeNo=3
myreels_project_open projectTitle="示例短剧" episodeNo=4
```

集号以上一步 `project_open list=true` 返回的 `EPx` 列表为准，不要假设一定从 1 开始或连续。

只对 agent 说“接入《示例短剧》”时，只会接入一集，不会自动接入全剧。

**第四步：检查并继续**

建议先看当前状态：

```text
myreels_snapshot runId=<接入返回的 runId>
```

然后从任务列表打开「项目设置」，确认画风、画幅、预算和模板已保存，再让 agent 继续分析或生成。

面板是只读视图（只有删除本机文件、退出登录、自主优化开关会写数据），所有生成操作都在会话里交给 agent 执行。

## 任务列表包含哪些项目

任务列表读取的是**本地 run 注册表**，不是 WebUI 的全部故事项目。

- **会出现在任务列表**：插件 `run_start` 创建并同步到 WebUI 的项目；通过 `project_open` 接入并管理的 WebUI 项目。
- **不会出现在任务列表**：只在 WebUI 中存在、但从未被插件创建或接入的项目；这类项目只在 `project_open list` 中出现。
- **WebUI 删除项目后**：本地 run 文件和产物仍然保留，但默认任务列表隐藏该项目；`project_open` 也不会再显示。
- **权限变化同理**：项目被删除、当前账号失去权限或后端返回 404 时，默认隐藏；网络错误或后端 5xx 不会隐藏。
- **查看本地历史**：`myreels_runs(includeDeleted=true)`，或 Web 面板访问 `/runs?includeDeleted=1`。

## 预览与成片

- **资产预览**：剧名那一行右侧的「资产预览」，一个页面三个 tab：资产（参考图/音色）、分镜（逐镜视频）、成片（已出的 epNN.mp4，按集升序，可直接播放；播放不了按卡片里的本地路径用系统播放器打开）。资产卡片下可展开「候选快照」：抽卡/重做产生的历史图都会保留在这里（不删除、可切回），默认只显示最近 12 张。生成的角色音色样本限制在 5~10 秒：朗读文本按约 30 个有效字设计（避免过短），模型读出超过 10 秒自动裁剪为 10 秒；若模型仍读出不足 5 秒会提示重新生成或换音频模型。
- **音色参考注入（与 WebUI 提交版一致）**：生成分镜视频时，对本镜解析出的每个发声角色各传一条参考音频（不按值去重，超出模型 maxFiles 的角色记入 `capped` 回报），并按 WebUI 提交版格式注入「音频参考：角色名的台词配音使用<<<audioN>>>中的音色。」（有「首帧使用…」预埋行时排在首帧行之后，否则在最前面）（N 与 `audios` 数组下标一一对应；多个角色共用同一音色文件也各自占一个槽位与编号）。提示词放不下时只跳过文字指令、音频仍照常注入；`【负面提示词】` 仍保留在正文末尾。
- **预览页音色试听**：预览 HTML 会把已绑定角色的音色样本内嵌为 `data:` URI（≤600KB 原样内嵌；更长的旧音频先用 ffmpeg 压成单声道 48kbps、最多 30 秒的试听版），所以 DSH 右栏文档预览的静态沙箱（`media-src data:`）里也能直接点播放试听；内嵌总预算 8MB，超出或失败时保留远程地址。未绑定角色在右栏不显示推荐音色/按钮，请到任务列表【资产预览】面板试听推荐音色并绑定（面板内保留生成/上传/解绑和推荐音色试听）。
- **任务详情**：点任意一条 run，展开「任务详情」，能看到集数、资产有图数、分镜视频数、下一步建议和成片路径。
- **预览成片**：该集有视频后，详情卡里出现「预览成片」，直接在面板内播放；也可以在会话中用 `myreels_preview` 生成本地 HTML 画廊。本地预览 HTML 会把平台缩略图内嵌成 data: URI，因此在 DSH 右栏「文档预览」（静态沙箱：无脚本、无外网图片）也能直接看图；点击缩略图用原生 details 放大。单资产/单分镜/小页面会额外内嵌原图（总预算 8MB），点击放大可看原图；全量页只内嵌缩略图（图多时压缩到 360px），静态预览里放大显示的是缩略图（交互模式/资产预览面板里点击会走远程原图灯箱）；看原图/分镜视频、管理音色（绑定/生成/上传）请走左栏【MyReels Studio】→ 项目【资产预览】。成片 tab 会把成片用 ffmpeg 压成 480p 预览版（H.264+AAC，缓存在预览 media/，总预算 20MB）以 data: video 内嵌，DSH 文档预览里可直接播放/拖进度条；原画质原片仍在 成片/epNN.mp4。 右栏文档预览里角色音色区只对已绑定音色的角色显示试听；未绑定角色只提示前往资产预览页绑定，不显示也不试听推荐音色，也不提供绑定 / 生成 / 上传按钮；任务列表【资产预览】面板（内嵌同源页面）保留完整交互：推荐音色试听、绑定 / 生成 / 上传 / 解绑；页面顶部用醒目提示写明进入路径：点击 DSH 左栏【MyReels Studio】→ 在任务列表找到项目 → 点击项目行右侧的【资产预览】，在「角色音色（试听）」卡片里试听推荐音色、绑定 / 生成 / 上传音色。
- **成片文件**：正式成片在 `<产物根>/<剧名>/成片/epNN.mp4`；分镜拼接、预览版、字幕和检查单在 `<产物根>/<剧名>/素材/epNN/`。有分镜缺失时只输出 `epNN.partial.mp4`，不会覆盖正式成片。
- **项目报告**：用 `myreels_report` 输出 Markdown 报告，详情卡里也有「查看报告」入口。

## 登录说明

- 走 MyReels 账号登录，插件里不需要填写账号密码或开发者令牌
- 扫码登录如果停在成功页，改用「在浏览器中打开」完成
- 「退出登录」只清除插件登录态，不删除项目文件

## 站点切换（myreels.tv / myreels.ai）

插件按站点区分 API、登录页和媒体域名，默认 `tv`（中国站）：

| site | API | 登录页 | 媒体 |
| --- | --- | --- | --- |
| `tv` | api.myreels.tv | myreels.tv | image.myreels.tv |
| `ai` | api.myreels.ai | myreels.ai | image.myreels.ai |

切换方式二选一，效果相同：

- 面板右上角的下拉框（推荐）：写回插件配置，插件重启一次，本地登录态会被清除，需要重新登录
- 改 `cordis.patch.yml` 的 `site`：适合脚本化/首次安装时预置

补充说明：

- `webBaseUrl`、`mediaHost` 由 API 域名自动推导，不需要单独配；`baseUrl` 只在需要指向自定义/测试环境时使用，它会覆盖 `site`
- 切换站点后旧 run 仍指向原站点的项目 id，接口会 404，但本地文件不会丢；两边数据不互通，不会自动迁移

## 主要能力

### 剧本与项目

- 剧本格式识别与校验
- 按集拆分、批量提交分析
- 项目设置、画风、比例和预算确认
- 剧本优化前后的剧情保真检查

**剧本分析模式（与 WebUI 同步）**

权威定义来自分析工具 schema：`GET /api/v1/tools/story-analyzer-analysis` 的 `userInputSchema.script_mode`。插件读写项目 metadata 里的 `scriptAnalyzerScriptMode`：

| 值 | 下拉项 | 含义（来自 schema description） |
| --- | --- | --- |
| 0 | 普通本 | 完整自动分析 |
| 1 | 导演本（直通） | 导演正文基本原样作为分镜 |
| 2 | 导演本（编译） | 锁定导演本镜头结构，由 LLM 补全成标准视频提示词 |

- 设置页的下拉选项直接读线上 schema，MyReels 再改文案或取值时插件自动跟随；读不到时回退内置表。
- 旧字段 `scriptAnalyzerIsDirectorScript`（布尔）继续兼容：读取时作为兜底，写回时同步一份。
- 设置页、`run_start` 的 `scriptAnalyzerScriptMode`、`script_check classify` 的推荐值都用这套 0/1/2。
- 提交分析时带 `script_mode`（0/1/2）与 `script_processing_mode`；值为 0 时后者为 `script_standard`，1 或 2 时为 `director_storyboard`。

### 资产

- 角色、场景、物品、生物资产
- 资产变体与参考图
- 资产提示词审查、修复和一致性检查

### 分镜与视频

- 分镜清单、时长和台词检查
- 逐镜生成与失败重试
- 视频模型、时长和预算约束
- 分镜参考图、变体连续性和镜头合同检查

### 成片

- `myreels_render`：把该集分镜视频按顺序拼接为整集 mp4（默认归一化 1080x1920 / 30fps）。缺镜时只输出 `<剧名>/素材/epNN/epNN.partial.mp4`，不覆盖正式成片。
- `myreels_finish`：归一化 + 拼接 + 烧字幕，同时产出检查单与修复清单，默认写 `<剧名>/素材/epNN/epNN.preview.mp4`；传 `final=true` 才写正式成片 `<剧名>/成片/epNN.mp4`，旧成片自动归档到 `<剧名>/素材/epNN/history/epNN.<时间戳>.mp4`。
- 字幕：文字与台词逐字一致（ASR 只用于对时）；断句由 Agent 写入 `epNN.subtitle-plan.json` 决定，`myreels_finish` 按该方案生成 `epNN.srt` 并烧录，横屏 / 竖屏 / 方屏自动选字号与行距。
- 精修：`myreels_finish` 会给出素材包和 `epNN.review.md`、`epNN.repair.json`，按清单在剪映里修完导出后覆盖 `<剧名>/成片/epNN.mp4`。
- 产物根目录默认 `<工作区>/myreels-runs`，可用 `myreels_storage set` 改（`workspaceDir` / `runsRoot`）。
- Markdown 项目报告：`myreels_report` 输出 `<剧名>/素材/epNN/report.md`。

## 本地数据

- 登录凭据只保存在本机
- 图片、分镜视频和成片默认放在工作区的 `myreels-runs/`；`myreels_storage get` 查看当前产物根目录，`set` 可改
- 目录结构：
  - `<root>/<剧名>/成片/epNN.mp4` 正式成片
  - `<root>/<剧名>/素材/epNN/epNN.mp4` 分镜拼接；`epNN.preview.mp4` 预览版；`epNN.partial.mp4` 缺镜版
  - `<root>/<剧名>/素材/epNN/` 下还有 `epNN.srt`、`epNN.subtitle-plan.json`、`epNN.review.md`、`epNN.repair.json`、`report.md`、`history/`
- 不要把登录凭据或环境变量文件提交到仓库

## 开发

```bash
npm test
```

测试覆盖剧本、提示词、状态、HTTP、媒体、参考图和资产审查等模块。

## 许可

项目代码版权归项目所有者所有。使用、复制或再分发前请遵循仓库中的许可说明。
