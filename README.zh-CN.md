# 🛡️ Agent Warden（中文说明）

**本地 AI 编程助手的行车记录仪、账单估算与防闯祸防火墙。**

[English](./README.md) | 简体中文

同时跑多个 AI 编程助手时（直接用，或通过多 Agent 工作台），最常见的三类事故是：反复重试同一个失败命令空烧额度、读取了 `.env` 或私钥、执行了 `rm -rf` 这类不可逆操作。

Agent Warden 读取这些工具本来就写在本机硬盘上的会话日志，告诉你每个会话大概花了多少、碰了哪些东西；还可以作为 `PreToolUse` 钩子挡在每一次工具调用前面。不用注册账号，不连任何云服务，只监听 `127.0.0.1`。

## 功能

- **零配置历史扫描**：读取 `~/.codex`、`~/.claude`、`~/.gemini/antigravity`，展示估算花费、缓存节省、项目排行与近 14 天趋势。Codex 分叉会话会跨文件去重，共享历史只算一次。
- **死循环熔断**：同一工具连续 N 次（默认 3 次）提交完全相同的参数时触发。
- **敏感凭证防护**：识别对 `.env*`、SSH 私钥、`auth.json`、`.npmrc`、`*.pem` 的访问；API 密钥、数据库连接串、私钥块在展示前自动打码。
- **高危命令拦截**：`rm -rf`、`git reset --hard`、`git push --force`、`DROP/TRUNCATE`、`chmod -R 777`、`mkfs`/`dd`。只检查终端执行类工具，代码文件里“提到”这些命令不会误报。
- **弹窗审批**：带 15 秒倒计时，超时自动拦截；也可以设为直接拦截。
- **晒图战报卡**：默认隐藏真实项目目录名。
- 中英文界面一键切换。

> [!NOTE]
> 金额是**估算值**，不是账单。内置单价只是粗略默认值，可以在 `~/.agent-warden/pricing.json` 按模型覆盖：
>
> ```json
> { "rules": [ { "match": "gpt-6", "inputPerMillion": 2, "cachedInputPerMillion": 0.5, "outputPerMillion": 8, "contextWindow": 400000 } ] }
> ```
>
> `match` 是模型名里包含的字符串（不区分大小写），按顺序匹配第一条。

## 从源码运行

需要 Node.js 22.13+（推荐 24 LTS）和 pnpm。

```bash
git clone https://github.com/yeyongjian1/agent-warden.git
cd agent-warden
pnpm install

pnpm run desktop   # 桌面窗口 + 菜单栏/托盘图标
pnpm start         # 在浏览器打开本地控制台
node dist-server/cli/warden.js status   # 终端快速摘要（需先构建）
```

## 桌面安装包

推送 `v*` 标签后，GitHub Actions 会在三个系统上分别打包（macOS `.dmg`、Windows `.exe`、Linux `.AppImage`），并上传到 Release 草稿。目前安装包**未签名**：macOS 首次打开请右键应用选择“打开”。

本地打包：`pnpm run dist`（或 `pnpm run dist:dir` 生成免安装目录）。

## 接入实时拦截

打开“防闯祸防火墙”页，复制对应工具的配置：

| 工具 | 配置文件 | 额外步骤 |
| :--- | :--- | :--- |
| Claude Code | `~/.claude/settings.json` | 无 |
| OpenAI Codex | `~/.codex/hooks.json` | 在 Codex 中输入 `/hooks` 审核启用 |

两者都使用 `PreToolUse` 钩子格式 `{ "hooks": [ { "type": "command", "command": "...", "timeout": 30 } ] }`。生成的命令自带完整绝对运行路径（桌面安装包版直接复用内置运行时），即使从程序坞启动 AI 工具、环境变量里没有 `nvm` 也能正常生效。

Agent Warden 没有运行时，钩子会**放行**（失败放行），关掉 Warden 不会卡住你的 AI 工具。

不想配置也能体验：防火墙页的“一键演练”可以模拟死循环、读取 `.env`、`rm -rf` 三种场景。

## 隐私

- 全部在本机运行，服务只绑定 `127.0.0.1`，并拒绝跨站请求。
- 只读取日志，不修改、不上传。
- 配置保存在 `~/.agent-warden/`，权限为 `0600`。

## 开发

```bash
pnpm test        # 构建并运行单元测试
pnpm run dev     # 后端 + Vite 热更新
```

## 开源协议

MIT
