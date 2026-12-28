# Subagents & Workers (`subagentes`)

[English](README.md) · [简体中文](README.zh-CN.md)

An Orca plugin that adds a live right-sidebar panel and status bar badge to inspect and control native subagents, orchestration workers, and background commands in real time.

![See every subagent and worker running for you, live, without hunting through tabs.](assets/cover.png)

**See every subagent and worker running for you, live, without hunting through tabs.**

## Preview

![Subagents & Workers preview](assets/preview.png)

## Features

- **This chat / All views:** Quickly see active and completed subagents, orchestration workers, and background commands for the current chat or grouped across all open chats.
- **Full-height reader:** Inspect prompts, collapsible tool steps (with plain-English summaries for common shell/git commands), reasoning blocks, markdown replies, and live command output tails.
- **Live controls:** Send follow-up instructions to active orchestration workers, stop running workers, and release reclaimable worker terminals.
- **Status bar badge:** Shows the active count of running/waiting subagents and workers, automatically hiding itself when idle.
- **Search & quick switch:** Filter items by title, parent chat, workspace, or last output line, and jump between items inside the reader header.
- **9 languages:** Automatic detection with manual override via `language` (`en`, `zh-CN`, `es`, `ja`, `ko`, `pt-BR`, `de`, `fr`, `ru`).
- **Cross-platform:** Works on Windows, macOS, and Linux.

## How it works

This plugin runs with the `trusted-worker` profile and combines three local sources:

1. **Read-only local SQLite databases:** Reads `agent-session-domain.db` and `orchestration.db` in **read-only** mode (using Node's built-in `node:sqlite`) to retrieve orchestration metadata, session titles, native subagent rows/steps, and finished background command entries.
2. **Local Orca RPC client (`RuntimeClient`, read-only):** Connects to Orca's local runtime client strictly for read-only calls (`window.list`, `session.tabs.listAll`, `agentSession.history`, and `orchestration.workerList`). The mutating `openTab` / `agentSession.reveal` action was removed in `1.1.0`.
3. **Official `orca` CLI:** Invokes `orca orchestration send`, `worker-stop`, and `worker-release` when you use the control actions in the panel. Every `dispatchId` is strictly validated before being passed to the public `orca` CLI.

Database paths are resolved per operating system:

| Platform | Orca data directory |
| :--- | :--- |
| Windows | `%APPDATA%\orca` |
| macOS | `~/Library/Application Support/orca` |
| Linux | `$XDG_CONFIG_HOME/orca` (fallback: `~/.config/orca`) |

> **Note:** If a provider stores a subagent prompt encrypted (for example, Codex UUID runs), the reader displays a clear notice instead of prompt text. No data is ever written directly to Orca's SQLite databases.

## Requirements

- Orca `>= 1.4.300` (with Node runtime supporting `node:sqlite` for local metadata reading)
- `orca` CLI available in the default install path or in `PATH` (needed for worker send/stop/release actions)

## Installation

From GitHub:

```bash
orca plugin install https://github.com/gomez5757/orca-plugin-subagentes --approve
```

From a local clone:

```bash
orca plugin validate ./subagentes
orca plugin install ./subagentes --approve
```

## Settings

| Key | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `hiddenWorktreeSuffixes` | `string` | `.orca/subagents` | Comma-separated, case-insensitive path suffixes for background worker worktrees grouped under **Subagents (background)**. Leave empty to disable special grouping. |
| `language` | `string` | `auto` | Display language (`auto`, `en`, `zh-CN`, `es`, `ja`, `ko`, `pt-BR`, `de`, `fr`, `ru`). |

## Permissions & Capabilities

- `workspace:read` — read workspace state and subscribe to workspace change events.
- `settings:own` — read plugin settings (`hiddenWorktreeSuffixes`).
- Execution profile: `trusted-worker` — required for read-only access to Orca's local SQLite databases, file watching for live refreshes, connecting to Orca's local RPC client, and invoking the `orca` CLI for worker controls.

---

## Resumen en español

Plugin para Orca que añade un panel lateral derecho y un indicador en la barra de estado para ver y controlar en directo subagentes nativos, workers de orquestación y comandos en segundo plano.

- Lee en **solo lectura** las bases locales de sesiones y orquestación de Orca (`agent-session-domain.db` y `orchestration.db`).
- Usa el cliente RPC local de Orca (`RuntimeClient`) solo en lectura para consultar pestañas, historiales y comandos vivos (la acción `openTab` / `agentSession.reveal` se eliminó en `1.1.0`), y la CLI oficial `orca` para enviar indicaciones, parar o liberar workers validando estrictamente cada `dispatchId`.
- Multiplataforma (Windows, macOS y Linux) y configurable mediante `hiddenWorktreeSuffixes` (sufijos separados por comas para agrupar worktrees de segundo plano bajo `Subagents (background)`).

## License

MIT — © 2026 gomez5757
