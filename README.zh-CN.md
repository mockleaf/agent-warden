# 🛡️ Agent Warden（中文说明）

**本地 AI 编程助手的行车记录仪、账单雷达与 `PreToolUse` 防闯祸防火墙。**

[English](./README.md) | 简体中文

[![CI](https://github.com/mockleaf/agent-warden/actions/workflows/ci.yml/badge.svg)](https://github.com/mockleaf/agent-warden/actions/workflows/ci.yml)
[![Releases](https://img.shields.io/github/v/release/mockleaf/agent-warden?include_prereleases&label=Desktop%20App&color=34d399)](https://github.com/mockleaf/agent-warden/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](./LICENSE)
[![Local-First](https://img.shields.io/badge/Privacy-100%25%20本机运行-38bdf8.svg)](#隐私与安全)
[![Agents](https://img.shields.io/badge/支持-Claude%20Code%20%7C%20Codex%20%7C%20Gemini-f59e0b.svg)](#核心功能)

同时跑多个 AI 编程助手时（直接用，或通过多 Agent 工作台），最常见的三类事故是：反复重试同一个失败命令空烧额度、读取了 `.env` 或私钥、执行了 `rm -rf` 或强制推送这类不可逆操作。

**Agent Warden** 直接扫描这些工具写在本机硬盘上的会话日志，算清每个会话大概花了多少、省了多少缓存费、碰过哪些敏感目标；还可以作为 `PreToolUse` 钩子挡在每次工具执行前。免注册、零云端上报，只监听本机 `127.0.0.1`。

<p align="center">
  <img src="./assets/demo.gif" alt="Agent Warden — 10秒实机总览、15秒倒计时拦截弹窗与晒图战报演示" width="100%" />
</p>

## 5 秒快速体验

### 方式一 · 一行命令免安装启动（Node.js 22.13+）

零第三方运行时依赖（包体积约 220 KB），一行命令直接扫描本机记录并在浏览器打开雷达面板：

```bash
npx agent-warden          # 启动本地可视化面板 http://127.0.0.1:4789
npx agent-warden status   # 在终端直接输出本机账单与风险速览
```

### 方式二 · 开箱即用原生桌面安装包（电脑没装 Node 也能直接用）

前往 [**GitHub Releases**](https://github.com/mockleaf/agent-warden/releases) 下载对应系统安装包——内置独立运行时、关窗常驻顶部菜单栏/右下角系统托盘、支持开机静默自启与**界面内一键接入钩子**：

| 系统与硬件 | 安装包文件名 | 特性说明 |
| :--- | :--- | :--- |
| **macOS · Apple Silicon**（M1–M4） | `Agent-Warden-*-mac-arm64.dmg` | 顶部菜单栏实时显示花费；拦截瞬间 `0ms` 自动弹回审批窗；支持开机自启 |
| **macOS · Intel 芯片** | `Agent-Warden-*-mac-x64.dmg` | 面向 Intel 款 Mac 的独立原生安装包 |
| **Windows 10 / 11 · 向导安装版** | `Agent-Warden-Setup-*-win-x64.exe` | 支持自选安装路径（如 D 盘），点 `×` 最小化常驻右下角托盘，自带干净卸载向导 |
| **Windows 10 / 11 · 免安装绿色版** | `Agent-Warden-Portable-*-win-x64.exe` | 免安装单文件便携版，不写注册表，双击即用 |
| **Linux**（x64） | `Agent-Warden-*-linux-x64.AppImage` | 单文件免安装运行（`chmod +x` 后直接启动） |

> **开源免证书包首次打开提示：**
> - **macOS**：拖入 `Applications` 后首次请**右键图标 → 打开**；若系统提示“已损坏/无法验证开发者”，在终端执行一次 `xattr -cr "/Applications/Agent Warden.app"` 即可正常打开。
> - **Windows**：首次启动若弹出蓝色保护框，点击 **更多信息 → 仍要运行** 即可。

### 方式三 · 从源码运行

需要 Node.js 22.13+（推荐 24 LTS）和 `pnpm`：

```bash
git clone https://github.com/mockleaf/agent-warden.git
cd agent-warden
pnpm install

pnpm run desktop   # 启动原生桌面窗口 + 顶部菜单栏/托盘常驻图标
pnpm start         # 在浏览器打开本地控制台
```

## 核心功能

- **对齐 Orca 全生态 30 款工具扫描与厂商开关**：覆盖 `Claude Code`、`OpenAI Codex`、`Antigravity / Gemini`、`Cursor`、`OpenCode`（SQLite）、`GitHub Copilot`、`Cline / Kilo / Roo`、`CodeBuddy`、`Qoder`、`Qwen Code`、`ZCode`、`Kimi`、`Trae`、`Grok`、`Devin`、`Factory Droid`、`Kiro`、`OMP`、`Pi`、`OpenClaw`、`Hermes`、`Goose`、`Continue`、`Aider` 等，支持按厂商/单工具自由开关，以及总览页多维时间筛选（今日 / 近 7 天 / 近 14 天 / 近 30 天 / 全部时间）。
- **死循环重试熔断**：同一工具连续 N 次（默认 3 次）提交完全相同的实质性参数时自动拉闸；自动忽略轮询等待工具，人工点“放行”后重新起算计数。
- **敏感凭证防外发与自动打码**：拦截对 `.env*`、SSH 私钥、`auth.json`、`~/.aws/credentials`、`~/.kube/config`、`.npmrc`、`*.pem` 的访问；API 密钥、数据库连接串密码与私钥块在落盘展示前全部本机打码（`***REDACTED***`）。
- **线性时间（`O(N)`）高危命令拦截**：精准识别 `rm -rf`（含 `rm ./dist -rf`）、`git reset --hard`、`git push --force` / `+main`（放行安全的 `--force-with-lease`）、`DROP/TRUNCATE`、`chmod -R 777`、`mkfs`/`dd`、`xargs` / `find -exec` 及 `bash -lc "..."` / `"$(...)"` 嵌套子命令；只检查命令执行工具，写代码或提交说明里“提到”这些词绝不误报。
- **15 秒读秒挂起审批**：拦截瞬间暂停 AI 进程并弹出倒计时确认窗（超时或终端 `Ctrl+C` 中断自动收敛拦截），也可切换为全自动静默拦截。
- **晒图战报卡生成**：一键导出高清暗黑风战报 PNG 或复制到剪贴板，默认隐藏真实项目目录名防泄密。
- **跟随系统 / 浅色 / 深色三态主题、超宽全屏自适应布局与中英双语切换**。

> [!NOTE]
> 金额是**估算值**，不是官方账单。内置单价只是粗略默认值，随时可在 `~/.agent-warden/pricing.json` 按模型自定义覆盖（下次点击扫描立即热生效）：
>
> ```json
> { "rules": [ { "match": "gpt-6", "inputPerMillion": 2, "cachedInputPerMillion": 0.5, "outputPerMillion": 8, "contextWindow": 400000 } ] }
> ```
>
> `match` 为模型名子串（不区分大小写），按顺序命中第一条规则。

## 接入真实 AI 实时拦截（`PreToolUse`）

打开“防闯祸防火墙”页，点击 **「一键接入」** 即可自动备份原配置（`.warden.bak`）并安全合并钩子（即使后续直接删除桌面应用也会自动失败放行，绝不阻塞终端）；也可以手动复制粘贴：

| 工具 | 配置文件 | 额外步骤 |
| :--- | :--- | :--- |
| **Claude Code** | `~/.claude/settings.json` | 无 |
| **OpenAI Codex** | `~/.codex/hooks.json` | 在 Codex 中输入 `/hooks` 审核启用 |

生成的钩子命令自带当前运行时的完整绝对路径（桌面安装包直接通过 `ELECTRON_RUN_AS_NODE=1` 复用内置运行时），即使从 macOS 程序坞启动 AI 工具、环境变量里没有 `nvm` 也能稳定拦截。

当 Agent Warden 未运行时，钩子默认**失败放行**（返回 `0`），关掉 Warden 绝不会卡住你的正常终端工作。不想改配置也能立即体验：点击防火墙页的**“一键演练拦截效果”**即可模拟三大高危场景。

## 隐私与安全

- **100% 纯本机运行**：仅绑定 `127.0.0.1` 回环网卡，内置严格的 `Host`、`Origin`、`Sec-Fetch-Site` 与 `Content-Security-Policy`（`default-src 'self'`）防跨站与零外联策略。
- **只读不改**：只读取会话日志，不修改原文件、不向任何外部服务器发送数据。
- **最小权限存储**：`~/.agent-warden/` 下的策略与运行端口文件均以 `0600` 仅当前用户读写权限保存。

## 开发与打包

```bash
pnpm test          # 构建并运行全部 29 项单元与集成测试
pnpm run dev       # 后端 + Vite 热更新开发模式
pnpm run dist      # 在本机打包桌面安装程序
```

## 开源协议

[MIT](./LICENSE)
