# 安装与升级

## 1. 仓库地址

```text
https://github.com/myreelsai/myreels-studio
```

仓库已公开，可以直接匿名克隆，不需要 GitHub 登录、PAT 或 SSH。

不要提交或拷贝本机凭据文件：`auth.json`、`.secret.json`、`.env`。

## 2. 安装到当前 DSH profile

### 方式一：npm 安装（推荐）

在「插件管理 → 添加插件」中填写：

```text
@myreels/myreels-studio
```

或：

```text
plugin_manager
  action = install_bundle
  target = @myreels/myreels-studio
```

命令行方式：

```bash
dsh plugin --profile <profile> add @myreels/myreels-studio
```

### 方式二：DSH GitHub 网络安装

在「插件管理 → 添加插件」中填写：

```text
https://github.com/myreelsai/myreels-studio
```

或：

```text
plugin_manager
  action = install_bundle
  target = https://github.com/myreelsai/myreels-studio
```

如果提示 `connection to github.com timed out`，说明网络到 GitHub 不稳定，改用本地安装。

### 方式三：克隆后本地安装

```bash
git clone https://github.com/myreelsai/myreels-studio.git
cd myreels-studio
```

建议保持固定目录，例如：

```text
D:\plugins\myreels-studio
```

然后把路径发给 agent，在会话里说：

```text
把 D:\plugins\myreels-studio 这个目录安装成 DSH 插件
```

或者：

```text
plugin_manager
  action = install_bundle
  target = <本地 myreels-studio 目录>
```

如果已经安装过旧版本，先卸载：

```text
plugin_manager
  action = remove_bundle
  target = @local/myreels-studio   # 更早的本地开发版；新版包名为 @myreels/myreels-studio
```

再安装新版本。

如果出现：

```text
ERR_PNPM_EPERM rename ... node_modules\@local\myreels-studio
```

这是旧插件仍被 DSH 占用，不是 GitHub 权限问题。卸载旧版并重启 DSH 后重新安装。

## 3. 生效

安装后刷新 DSH 页面。  
代码更新后：只改了 `lib/` 或 `client.js`，`git pull` 后重启 DSH；改了 `package.json` 的依赖，才需要重新执行 `remove_bundle` + `install_bundle`。  
也可直接对 agent 说「帮我升级一下 myreels studio 插件」，agent 会调用 myreels_upgrade（本地 Git 克隆自动 git pull + DSH HMR 热重载；GitHub 网络安装会自动走 plugin_manager 重装并热应用）；版本升级后仍建议重启 DSH 确认完全生效。

## 4. 验证

在 DSH 会话中执行：

```text
myreels_env_check dry = true
```

确认：

- 左侧栏出现 MyReels Studio
- 打开面板能看到 run 列表
- 点击登录可以打开 MyReels 登录窗口

## 5. 升级

```bash
cd myreels-studio
git pull
```

然后重启 DSH；依赖有变化时重新安装。

0.1.48 起也可直接对 agent 说：

```text
帮我升级一下 myreels studio 插件
```

agent 会调用 `myreels_upgrade`：本地 Git 克隆自动 `git pull --ff-only` 并触发 DSH HMR 热重载；GitHub 网络安装则按返回的步骤调用 `plugin_manager` 重装并热应用；**版本升级后仍建议重启 DSH 确认完全生效**。

> `myreels_upgrade` 从 0.1.48 起内置；0.1.47 及更早版本需要先手动更新到 0.1.48 一次。

## 6. 环境

插件默认已配置好服务地址（`site: tv`），通常无需改动。

切换站点有两种方式，效果相同：

1. 面板右上角的站点下拉框（`tv` / `ai`）：写回插件配置，插件重启一次，本地登录态会被清除，需要重新登录。
2. 直接改 `cordis.patch.yml` 的 `site`：`tv` = 中国站（api.myreels.tv / myreels.tv / image.myreels.tv），`ai` = 国际站（api.myreels.ai / myreels.ai / image.myreels.ai）。web 与媒体域名由 API 域名自动推导，不用单独配。

只有需要指向自定义/测试环境时才填 `baseUrl`——它会覆盖 api/auth/gen 三个地址，同时也会覆盖 `site` 的效果。

如需切换环境，请修改插件配置里的地址，并先确认已有项目数据在新环境中的位置——不同环境的存储不互通，不会自动迁移。
