# 🛡️ Agent Warden

**A local flight recorder, token cost radar & `PreToolUse` runaway firewall for AI coding agents.**

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/mockleaf/agent-warden/actions/workflows/ci.yml/badge.svg)](https://github.com/mockleaf/agent-warden/actions/workflows/ci.yml)
[![Releases](https://img.shields.io/github/v/release/mockleaf/agent-warden?include_prereleases&label=Desktop%20App&color=34d399)](https://github.com/mockleaf/agent-warden/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](./LICENSE)
[![Local-First](https://img.shields.io/badge/Privacy-100%25%20On--Device-38bdf8.svg)](#privacy)
[![Agents](https://img.shields.io/badge/Supports-Claude%20Code%20%7C%20Codex%20%7C%20Gemini-f59e0b.svg)](#features)

When you run several coding agents in parallel — directly or inside a multi-agent workspace — three things tend to go wrong: an agent loops on the same failing command burning tokens, reads a `.env` file or private key, or executes something irreversible like `rm -rf` or `git push --force`.

**Agent Warden** indexes the session logs your agents already write to disk, shows what each session roughly cost and touched, and sits in front of every tool call as a local `PreToolUse` circuit breaker. Zero accounts, zero cloud telemetry — binds strictly to `127.0.0.1`.

<p align="center">
  <img src="./assets/demo.gif" alt="Agent Warden — 10-second live overview, 15s countdown firewall & share card demo" width="100%" />
</p>

## Try in 5 Seconds

### Option 1 · One-Line Zero-Install CLI (Node.js 22.13+)

Zero runtime dependencies (~220 KB download) — scans your local sessions and opens the dashboard in your browser immediately:

```bash
npx agent-warden          # launch local web radar at http://127.0.0.1:4789
npx agent-warden status   # instant one-shot terminal summary
```

### Option 2 · Out-of-the-Box Native Desktop App (No Node.js Needed)

Download the pre-built installer for your system from [**GitHub Releases**](https://github.com/mockleaf/agent-warden/releases) — bundles its own runtime, lives in your menu bar / system tray, and supports **1-Click Hook Connection** inside the UI:

| Platform | Package | Highlights & First-Launch Note |
| :--- | :--- | :--- |
| **macOS · Apple Silicon** (M1–M4) | `Agent-Warden-*-mac-arm64.dmg` | Menu-bar live spend ticker + `0ms` popup on intercept + Launch at Login toggle |
| **macOS · Intel** | `Agent-Warden-*-mac-x64.dmg` | Same full native experience for Intel Macs |
| **Windows 10 / 11 · Installer** | `Agent-Warden-Setup-*-win-x64.exe` | Custom install folder (`C:\` or `D:\`), Desktop/Start shortcuts, close-to-tray shield |
| **Windows 10 / 11 · Portable** | `Agent-Warden-Portable-*-win-x64.exe` | Zero-install single `.exe` — double-click and run anywhere |
| **Linux** (x64) | `Agent-Warden-*-linux-x64.AppImage` | Single-file portable app (`chmod +x` and run) |

> **First-launch tip (open-source unsigned builds):**
> - **macOS**: After dragging `Agent Warden.app` into `Applications`, right-click → **Open** (or run `xattr -cr "/Applications/Agent Warden.app"` once in Terminal if macOS Gatekeeper blocks it).
> - **Windows**: If SmartScreen shows *"Windows protected your PC"*, click **More info → Run anyway**.

### Option 3 · Run from Source

Requires Node.js 22.13+ (24 LTS recommended) and `pnpm`:

```bash
git clone https://github.com/mockleaf/agent-warden.git
cd agent-warden
pnpm install

pnpm run desktop   # native desktop window + menu-bar / tray icon
pnpm start         # local web dashboard in your browser
```

## Features

- **Zero-config scan across 30+ AI coding tools (Orca-compatible)** — `Claude Code`, `OpenAI Codex`, `Antigravity / Gemini`, `Cursor`, `OpenCode` (SQLite), `GitHub Copilot`, `Cline / Kilo / Roo`, `CodeBuddy`, `Qoder`, `Qwen Code`, `ZCode`, `Kimi`, `Trae`, `Grok`, `Devin`, `Factory Droid`, `Kiro`, `Rovo`, `OMP`, `Pi`, `OpenClaw`, `Hermes`, `Goose`, `Continue`, `Aider`, and more — with per-vendor & per-tool toggle switches and time-window filtering (`Today / 7D / 14D / 30D / All Time`).
- **Runaway loop breaker**: trips when the same tool is called with identical functional arguments N times in a row (default 3; ignores harmless polling tools and resets cleanly when manually approved).
- **Secret & credential shield**: flags access to `.env*`, SSH keys, `auth.json`, `~/.aws/credentials`, `~/.kube/config`, `.npmrc`, `*.pem`, and redacts API keys, database URLs, and PEM blocks on-device before anything is rendered.
- **Linear-time (`O(N)`) destructive command blocker**: catches `rm -rf` / `rm ./dist -rf`, `git reset --hard`, `git push --force` / `+main` (while allowing safe `--force-with-lease`), `DROP/TRUNCATE`, `chmod -R 777`, `mkfs`/`dd`, `xargs` / `find -exec`, and `bash -lc "..."` / `"$(...)"` subcommands — without scanning code bodies or commit messages.
- **15-second hold-to-approve modal**: pauses the agent tool call with a live countdown (auto-blocks on timeout or `Ctrl+C` disconnect), or switch to fully automatic blocking.
- **Shareable Retina report card**, with workspace names masked by default (`Workspace #1 · #2 · #3`).
- **System / Light / Dark theme & full-screen layout** inspired by Orca, plus instant **English / 简体中文** toggle.

> [!NOTE]
> Costs are **estimates**, not invoices. Built-in per-model rates are rough defaults. Override them anytime in `~/.agent-warden/pricing.json` (hot-reloaded on next rescan):
>
> ```json
> { "rules": [ { "match": "gpt-6", "inputPerMillion": 2, "cachedInputPerMillion": 0.5, "outputPerMillion": 8, "contextWindow": 400000 } ] }
> ```
>
> `match` is a case-insensitive substring of the model name; the first matching rule wins.

## Connect Real-Time Guardrails (`PreToolUse`)

Open the **Live Firewall** tab and click **1-Click Connect** next to **Claude Code** or **OpenAI Codex** — Agent Warden automatically backs up your config (`.warden.bak`) and merges only its own `PreToolUse` entry without touching your other settings (or copy the JSON manually):

| Agent | Config file | Extra step |
| :--- | :--- | :--- |
| **Claude Code** | `~/.claude/settings.json` | — |
| **OpenAI Codex** | `~/.codex/hooks.json` | Run `/hooks` in Codex to approve the new hook |

Both use the standard `PreToolUse` command hook format (`exit 2` + `stderr` feedback on block). The generated command embeds the full absolute runtime path (or the desktop app's built-in runtime via `ELECTRON_RUN_AS_NODE=1`), so hooks work reliably even when your agent is launched from the macOS Dock without `~/.nvm` on `PATH`.

If Agent Warden is closed, the hook **fails open** (`exit 0`), so quitting Warden never stalls your terminal workflow. Want to test without touching configs? Use the **1-Click Live Firewall Playground** in the UI.

## Privacy & Security

- **100% On-Device**: binds exclusively to `127.0.0.1` with strict `Host`, `Origin`, `Sec-Fetch-Site`, and `Content-Security-Policy` (`default-src 'self'`) guards.
- **Read-Only Telemetry**: agent transcripts are read locally, never modified or uploaded anywhere.
- **Restricted Config Permissions**: `~/.agent-warden/` files are written with `0600` user-only permissions.

## Architecture

- `src/server/services/` — `CodexLogParser`, `CodexSessionAssembler`, `ClaudeLogParser`, `AntigravityLogParser`, `PricingCalculator`, `RiskDetector`, `FirewallService`, `SessionScannerService`, `RuntimeSecurityHelper`
- `src/server/controllers/` — thin loopback HTTP + Server-Sent Events controller
- `src/cli/` — zero-dependency `agent-warden` / `warden` CLI (`serve`, `hook`, `status`)
- `electron/` — native desktop shell, tray ticker, and instant intercept window popup
- `src/client/` — React 19 + Tailwind CSS v4 dashboard

## Development

```bash
pnpm test          # strict TypeScript build + 29 unit & integration tests
pnpm run dev       # backend + Vite hot reload
pnpm run dist      # package native desktop installer locally
```

## License

[MIT](./LICENSE)
