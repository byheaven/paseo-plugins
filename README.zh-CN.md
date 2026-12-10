# Paseo 插件仓库

独立可安装的 [Paseo](https://paseo.sh) 插件合集，面向多主机 Agent 协作场景。

[English README](README.md)

## 插件列表

### 收件箱（`paseo-ask-inbox`）

跨主机统一收件箱与对话内交互卡片插件：在同一界面聚合非阻塞 `ask_user_async` 提问卡、文本待回复、权限审批、执行报错与未读定时汇报；内置实时对话分屏、跨设备持久化草稿、汇报分块批注、可选「收件箱优先」侧栏视图、配额耗尽自动续跑以及可恢复报错自动重试；支持在插件设置中自定义项目分组、Bot 交办路由、文件预览扩展目录与主机名前缀裁剪。

- **从 Git 安装**：
  ```sh
  paseo plugin install git:byheaven/paseo-plugins:plugins/paseo-ask-inbox
  ```
- **功能与权限说明**：[plugins/paseo-ask-inbox/OVERVIEW.md](plugins/paseo-ask-inbox/OVERVIEW.md)

### 闲置压缩（`paseo-idle-compact`）

默认对 Paseo Bots（`personal-assistants`）长上下文会话在超过各引擎提示词缓存窗口且持续闲置后自动触发原生 `/compact`（普通任务会话可在输入框上方胶囊弹层按会话一键开启），同时在输入框上方实时展示上轮入口缓存命中率与闲置时长（支持 Antigravity、Claude Code、Codex），并提供跨主机缓存命中趋势与压缩节省统计看板。

- **从 Git 安装**：
  ```sh
  paseo plugin install git:byheaven/paseo-plugins:plugins/paseo-idle-compact
  ```
- **功能与权限说明**：[plugins/paseo-idle-compact/OVERVIEW.md](plugins/paseo-idle-compact/OVERVIEW.md)

## 更新方式

通过 Git 源安装后，各主机均以仓库默认分支 `main` 为准一键更新：

```sh
paseo plugin update --all --yes
```

更新远端主机：

```sh
paseo --host <host:port> plugin update --all --yes
```

## 本地开发与验证

每个插件均无非宿主运行时依赖，独立提供类型检查与单元测试：

```sh
cd plugins/paseo-ask-inbox
npm ci --ignore-scripts
npm run typecheck
npm test

cd ../paseo-idle-compact
npm ci --ignore-scripts
npm run typecheck
npm test
```

## 许可协议

[MIT](LICENSE)
