# 🛡️ Agent Warden

**A local flight recorder, token cost estimator and runaway-action firewall for AI coding agents.**

English | [简体中文](./README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](./LICENSE)
[![Local-First](https://img.shields.io/badge/Privacy-On--Device-38bdf8.svg)](#privacy)
[![Agents](https://img.shields.io/badge/Reads-Codex%20%7C%20Claude%20Code%20%7C%20Antigravity-f59e0b.svg)](#)

When you run several coding agents in parallel — directly, or through a multi-agent workspace — three things tend to go wrong: an agent keeps retrying the same failing command, it reads a `.env` file or private key, or it runs something irreversible like `rm -rf`.

Agent Warden reads the session logs these tools already write to your disk, shows what each session roughly cost and what it touched, and can sit in front of every tool call as a `PreToolUse` hook. No account, no cloud service; it only listens on `127.0.0.1`.

## Features

- **Zero-config history scan** of `~/.codex`, `~/.claude` and `~/.gemini/antigravity`: estimated spend, prompt-cache savings, per-project ranking and a 14-day trend. Forked Codex sessions are de-duplicated so shared history is counted once.
- **Runaway loop breaker**: trips when the same tool is called with identical arguments N times in a row (default 3).
- **Secret shield**: flags access to `.env*`, SSH keys, `auth.json`, `.npmrc`, `*.pem`, and redacts API keys, database URLs and PEM blocks before anything is displayed.
- **Destructive command blocker**: `rm -rf`, `git reset --hard`, `git push --force`, `DROP/TRUNCATE`, `chmod -R 777`, `mkfs`/`dd`. Only shell tools are inspected, so code you write that merely *mentions* these commands is not flagged.
- **Hold-to-approve** modal with a 15-second countdown (auto-blocks on timeout), or fully automatic blocking.
- **Shareable report card**, with workspace names masked by default.
- Chinese / English UI.

> [!NOTE]
> Costs are **estimates**, not invoices. Built-in per-model rates are rough defaults. Override them in `~/.agent-warden/pricing.json`:
>
> ```json
> { "rules": [ { "match": "gpt-6", "inputPerMillion": 2, "cachedInputPerMillion": 0.5, "outputPerMillion": 8, "contextWindow": 400000 } ] }
> ```
>
> `match` is a case-insensitive substring of the model name; the first matching rule wins.

## Quick start (from source)

Requires Node.js 22.13+ (24 LTS recommended) and pnpm.

```bash
git clone https://github.com/yeyongjian1/agent-warden.git
cd agent-warden
pnpm install

pnpm run desktop   # desktop window + menu-bar / tray icon
pnpm start         # local web dashboard in your browser
node dist-server/cli/warden.js status   # one-shot terminal summary (after a build)
```

## Desktop installers

Installers (macOS `.dmg`, Windows `.exe`, Linux `.AppImage`) are built by GitHub Actions when a `v*` tag is pushed and attached to a draft Release. Builds are currently **unsigned**: on macOS, right-click the app and choose *Open* the first time.

To build locally: `pnpm run dist` (or `pnpm run dist:dir` for an unpacked app).

## Connect real-time guardrails

Open the **Live Firewall** tab and copy the snippet for your agent:

| Agent | Config file | Extra step |
| :--- | :--- | :--- |
| Claude Code | `~/.claude/settings.json` | — |
| OpenAI Codex | `~/.codex/hooks.json` | Run `/hooks` in Codex to approve the new hook |

Both use the `PreToolUse` hook format `{ "hooks": [ { "type": "command", "command": "...", "timeout": 30 } ] }`. The generated command embeds the full absolute runtime path (or the desktop app's built-in runtime via `ELECTRON_RUN_AS_NODE=1`), so hooks work reliably even when your agent is launched from the macOS Dock without `~/.nvm` on `PATH`.

If Agent Warden is not running, the hook **allows** the call (fail-open), so closing Warden never blocks your agents.

You can try the whole flow without configuring anything: the **1-Click Playground** in the Live Firewall tab simulates a retry loop, a `.env` read and an `rm -rf`.

## Privacy

- Everything runs locally; the server binds to `127.0.0.1` only and rejects cross-origin requests.
- Logs are read, never modified or uploaded.
- Settings live in `~/.agent-warden/` with `0600` permissions.

## Architecture

- `src/server/services/` — log parsers (`CodexLogParser`, `ClaudeLogParser`, `AntigravityLogParser`), `CodexSessionAssembler`, `PricingCalculator`, `RiskDetector`, `FirewallService`, `SessionScannerService`
- `src/server/controllers/` — thin HTTP + Server-Sent Events controller
- `src/cli/` — `warden` CLI (`serve`, `hook`, `status`)
- `electron/` — desktop shell and tray
- `src/client/` — React 19 + Tailwind v4 dashboard

## Development

```bash
pnpm test        # type-safe build + unit tests
pnpm run dev     # server + Vite with hot reload
```

## License

MIT
