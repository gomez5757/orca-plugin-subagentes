[English](README.md) · 简体中文

# 子智能体与工作进程（`subagentes`）

为 Orca 添加实时右侧边栏面板和状态栏角标，用于实时查看与控制原生子智能体、编排工作进程（orchestration workers）以及后台命令。

## 预览

![预览](assets/preview.png)

## 主要特性

- **当前对话 / 全部视图：** 快速查看当前对话或跨所有打开对话汇总的运行中与已完成子智能体、编排工作进程及后台命令。
- **全高详情阅读器：** 查看提示词、可折叠工具步骤（常见 shell/git 命令附带通俗摘要）、推理块、Markdown 回复以及实时命令输出尾部。
- **实时控制：** 向活跃的编排工作进程发送后续指令、停止运行中的工作进程，并释放可回收的工作进程终端。
- **状态栏角标：** 显示正在运行/等待的子智能体和工作进程数量，空闲时自动隐藏。
- **搜索与快速切换：** 可按标题、父对话、工作区或最新输出行筛选，并在阅读器顶部快速切换不同条目。
- **支持 9 种语言：** 自动检测系统语言，也可通过 `language` 手动设置（`en`、`zh-CN`、`es`、`ja`、`ko`、`pt-BR`、`de`、`fr`、`ru`）。
- **跨平台：** 支持 Windows、macOS 与 Linux。

## 工作原理

本插件以 `trusted-worker` 配置运行，综合使用以下三个本地数据源：

1. **只读本地 SQLite 数据库：** 使用 Node 内置的 `node:sqlite` 以**只读**模式读取 `agent-session-domain.db` 与 `orchestration.db`，获取编排元数据、会话标题、原生子智能体条目/步骤以及已完成的后台命令记录。
2. **Orca 本地 RPC 客户端（`RuntimeClient`，仅只读）：** 连接 Orca 本地运行时客户端，仅用于只读查询（`window.list`、`session.tabs.listAll`、`agentSession.history`、`orchestration.workerList`）。`openTab` / `agentSession.reveal` 写操作已在 `1.1.0` 中移除。
3. **官方 `orca` CLI：** 在面板执行控制操作时调用 `orca orchestration send`、`worker-stop` 与 `worker-release`，并在调用前严格校验每个 `dispatchId`。

各操作系统下的数据库目录解析路径：

| 平台 | Orca 数据目录 |
| :--- | :--- |
| Windows | `%APPDATA%\orca` |
| macOS | `~/Library/Application Support/orca` |
| Linux | `$XDG_CONFIG_HOME/orca`（回退：`~/.config/orca`） |

> **说明：** 如果某服务商对子智能体提示词进行了加密（例如 Codex UUID 运行记录），阅读器会显示清晰提示而非提示词原文。本插件绝不会直接向 Orca 的 SQLite 数据库写入任何数据。

## 环境要求

- Orca `>= 1.4.300`（内置支持 `node:sqlite` 的 Node 运行时，用于读取本地元数据）
- 默认安装路径或 `PATH` 中可用的 `orca` CLI（用于发送指令、停止与释放工作进程）

## 安装

从 GitHub 安装：

```bash
orca plugin install https://github.com/gomez5757/orca-plugin-subagentes --approve
```

从本地克隆安装：

```bash
orca plugin validate ./subagentes
orca plugin install ./subagentes --approve
```

## 设置项

| 键名 | 类型 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `hiddenWorktreeSuffixes` | 字符串 | `.orca/subagents` | 用逗号分隔、不区分大小写的后台工作进程 worktree 路径后缀，匹配项将归入 **Subagents (background)** 分组。留空可关闭该分组。 |
| `language` | 字符串 | `auto` | 显示语言（`auto`、`en`、`zh-CN`、`es`、`ja`、`ko`、`pt-BR`、`de`、`fr`、`ru`）。 |

## 权限与运行配置

- `workspace:read` — 读取工作区状态并订阅工作区变更事件。
- `settings:own` — 读取插件设置（`hiddenWorktreeSuffixes`）。
- 执行配置：`trusted-worker` — 用于只读访问 Orca 本地 SQLite 数据库、监听文件变更以实时刷新、连接 Orca 本地 RPC 客户端，以及调用 `orca` CLI 执行工作进程控制。

## 许可证

MIT — © 2026 gomez5757
