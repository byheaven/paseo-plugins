# Paseo 插件仓库

独立可安装的 [Paseo](https://paseo.sh) 插件合集，面向多主机 Agent 协作场景。

[English README](README.md)

## 插件列表

### 设计画布（`paseo-design-canvas`）

面向 Paseo 多模型 Agent 的交互式共享设计画布插件（支持中英文界面，基于 MIT 协议的 `961853266hyt/paseo-plugins:plugins/design-canvas` 演进）：默认在右侧栏（Explorer）打开并与左侧会话窗口联动，支持离线 HTML/CSS/SVG 多画板渲染、定点插针评论、微调面板、画布直改文字/拖拽、可选任意在场 Agent 跨模型队列发送（不打断当前回合）、从左侧栏「设计」首页打开历史作品时自动联开原会话（已归档会话可选恢复原会话或新开会话）、单画板/批量 Retina PNG 一键导出、本地图片拖放/粘贴，以及默认仓库外存储（`~/.paseo/design-canvas/`，零污染代码仓库）。

- **安装（推荐：按插件独立静态 Registry 锁版本）**：
  ```sh
  paseo plugin install byheaven.github.io/byheaven/paseo-design-canvas
  ```
- **功能与权限说明**：[plugins/paseo-design-canvas/OVERVIEW.md](plugins/paseo-design-canvas/OVERVIEW.md)

### 收件箱（`paseo-ask-inbox`）

跨主机统一收件箱与对话内交互卡片插件：在同一界面聚合非阻塞 `ask_user_async` 提问卡、文本待回复、权限审批、终态执行报错与未读定时汇报；内置实时对话分屏、跨设备持久化草稿、汇报分块批注、可选「收件箱优先」侧栏视图，以及终态报错一键交办 Bot 切模；支持在插件设置中自定义项目分组、Bot 交办路由、文件预览扩展目录与主机名前缀裁剪。

- **安装（推荐：按插件独立静态 Registry 锁版本）**：
  ```sh
  paseo plugin install byheaven.github.io/byheaven/paseo-ask-inbox
  ```
- **功能与权限说明**：[plugins/paseo-ask-inbox/OVERVIEW.md](plugins/paseo-ask-inbox/OVERVIEW.md)

### 智能路由（`paseo-smart-router`）

原生新建会话多引擎智能路由与统一会话恢复插件：注册虚拟 `smart-router` Provider，在 `agent.create.before` 零代理无感改写到本机真实引擎（`claude`、`codex`、`better-paseo-antigravity` 等），按实时配额临期紧迫度与分级候选自动选模并动态调节 Codex Fast 节奏，在 `list_profiles` 聚合各订阅池实时余量；同时统一承担配额限流自动切模（等待 `>=30m` 自动同路由切健康候选）与自动续跑、Pi 订阅失效兜底、瞬时报错自动重试与 `switch_agent_provider` 工具。

- **安装（推荐：按插件独立静态 Registry 锁版本）**：
  ```sh
  paseo plugin install byheaven.github.io/byheaven/paseo-smart-router
  ```
- **功能与权限说明**：[plugins/paseo-smart-router/OVERVIEW.md](plugins/paseo-smart-router/OVERVIEW.md)

### 闲置压缩（`paseo-idle-compact`）

默认对 Bot 的长上下文会话在超过各引擎提示词缓存窗口且持续闲置后自动触发原生 `/compact`（普通任务会话可在输入框上方胶囊弹层按会话一键开启），同时在输入框上方实时展示上轮入口缓存命中率与闲置时长（支持 Antigravity、Claude Code、Codex），并提供跨主机缓存命中趋势与压缩节省统计看板。

- **安装（推荐：按插件独立静态 Registry 锁版本）**：
  ```sh
  paseo plugin install byheaven.github.io/byheaven/paseo-idle-compact
  ```
- **功能与权限说明**：[plugins/paseo-idle-compact/OVERVIEW.md](plugins/paseo-idle-compact/OVERVIEW.md)

## Bot 识别

三个插件都能识别 [`zwmmm/personal-assistants`](https://github.com/zwmmm/personal-assistants) 和 [`oliexe/paseo-bots`](https://github.com/oliexe/paseo-bots) 的 Bot 会话。其他插件或普通 Paseo 会话可以按 [Bot identity](docs/bot-identity.md) 里的标记接入。

## 更新方式

`main` 分支 CI 全绿后，GitHub Actions 会自动对比各插件目录的 Git 子树摘要，仅为实际有变动的插件推进 `https://byheaven.github.io/plugins/byheaven/<插件名>.json` 中的提交号；未改动插件保持原版本锁，不再被单仓其他提交牵连误报更新（仍支持直接 `git:byheaven/paseo-plugins:plugins/<插件名>` 安装，但会统一跟踪 `main` 最新提交）。

按具体插件 ID 单独更新（避免使用 `--all` 误扫第三方插件；若 `paseo-ask-inbox` 与 `paseo-smart-router` 同时有更新，先更新 `paseo-ask-inbox`）：

```sh
paseo plugin update paseo-ask-inbox --yes
paseo plugin update paseo-smart-router --yes
paseo plugin update paseo-design-canvas --yes
paseo plugin update paseo-idle-compact --yes
```

更新远端主机：

```sh
paseo --host <host:port> plugin update paseo-ask-inbox --yes
```

如需回退已通过静态 Registry 安装的插件，请在 `main` 上执行向前 `git revert` 并等待 CI 自动推进版本锁（Paseo Registry 安装源不支持 `--ref` 强制降级，旧祖先提交会被判定为 `installed-newer`）。

### 从旧 Git 安装迁移（完整保留设置）

已有直连 `git:` 安装无法通过普通 `paseo plugin update` 切换为静态 Registry，直接重装会报插件 ID 冲突，且 `paseo plugin remove` 会删除目标主机的 `~/.paseo/plugin-settings/<插件名>/`（含 `renderer.json` 等非 RPC 文件，同时保留 `plugin-data/<插件名>/`）。请在插件所在宿主机的空闲窗口按以下顺序逐个迁移（`paseo-ask-inbox` 先于 `paseo-smart-router`）：

```sh
id=paseo-ask-inbox
backup="$HOME/tmp/paseo-plugin-settings-backup/$id"
mkdir -p "$(dirname "$backup")"
[ -d "$HOME/.paseo/plugin-settings/$id" ] && cp -a "$HOME/.paseo/plugin-settings/$id" "$backup"
paseo plugin remove "$id"
[ -d "$backup" ] && cp -a "$backup" "$HOME/.paseo/plugin-settings/$id"
paseo plugin install "byheaven.github.io/byheaven/$id"
paseo plugin ls "$id" --json
```

## 本地开发与验证

每个插件均独立提供类型检查与单元测试：`paseo-ask-inbox` 与 `paseo-idle-compact` 无非宿主运行时依赖（`@getpaseo/plugin`、`react`、`react-native`、`@tanstack/react-query`、`zod` 均由 Paseo 宿主提供）；`paseo-smart-router` 额外依赖 `@getpaseo/client`，通过仓库内的 `package-lock.json` 与 `paseo-plugin.json` 中的 `build` 步骤独立安装。

```sh
cd plugins/paseo-design-canvas
npm ci --ignore-scripts
npm run typecheck
npm test

cd ../paseo-ask-inbox
npm ci --ignore-scripts
npm run typecheck
npm test

cd ../paseo-idle-compact
npm ci --ignore-scripts
npm run typecheck
npm test

cd ../paseo-smart-router
npm ci --ignore-scripts
npm run typecheck
npm test
```

多个插件共用的源码放在 `common/`，每个插件各带一份副本，以便单独安装和打包。改动时先改原件，再同步并测试：

```sh
node scripts/sync-common.mjs
bun test common
```

## 许可协议

[MIT](LICENSE)
