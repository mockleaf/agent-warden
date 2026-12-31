# 🛡️ Agent Warden

**A local flight recorder, token cost radar & `PreToolUse` runaway firewall for 30+ AI coding agents.**

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/mockleaf/agent-warden/actions/workflows/ci.yml/badge.svg)](https://github.com/mockleaf/agent-warden/actions/workflows/ci.yml)
[![Releases](https://img.shields.io/github/v/release/mockleaf/agent-warden?include_prereleases&label=Desktop%20App&color=34d399)](https://github.com/mockleaf/agent-warden/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](./LICENSE)
[![Local-First](https://img.shields.io/badge/Privacy-100%25%20On--Device-38bdf8.svg)](#privacy--security)
[![Agents](https://img.shields.io/badge/Supports-30%2B%20Agents%20%7C%20Claude%20%7C%20Codex%20%7C%20Cursor%20%7C%20OpenCode-f59e0b.svg)](#features)

When you run several AI coding agents in parallel — in terminals, IDEs, or multi-agent worktrees — three things tend to go wrong: an agent loops on the same failing command burning tokens, reads a `.env` file or SSH/cloud key, or executes something irreversible like `rm -rf` or `git push --force`.

**Agent Warden** indexes the session logs your agents already write to disk (with fork, sub-agent & streaming token deduplication), shows what each session roughly cost and saved via prompt caching, and sits in front of every tool call as a local `PreToolUse` circuit breaker. Zero accounts, zero cloud telemetry — binds strictly to `127.0.0.1`.

<p align="center">
  <img src="./assets/demo.gif" alt="Agent Warden — 10-second live overview, 15s countdown firewall & share card demo" width="100%" />
</p>

## Quick Start

### Option 1 · Out-of-the-Box Native Desktop App (No Node.js Needed)

Download the pre-built installer for your system from [**GitHub Releases**](https://github.com/mockleaf/agent-warden/releases) — bundles its own runtime, lives in your menu bar / system tray, and supports **1-Click Hook Connection** inside the UI:

| Platform | Package | Highlights & First-Launch Note |
| :--- | :--- | :--- |
| **macOS · Apple Silicon** (M1–M4) | `Agent-Warden-*-mac-arm64.dmg` | Menu-bar live spend ticker + `0ms` popup on intercept + Launch at Login toggle |
| **macOS · Intel** | `Agent-Warden-*-mac-x64.dmg` | Same full native experience for Intel Macs |
| **Windows 10 / 11 · Installer** | `Agent-Warden-Setup-*-win-x64.exe` | Custom install folder (`C:\` or `D:\`), Desktop/Start shortcuts, close-to-tray shield |
| **Windows 10 / 11 · Portable** | `Agent-Warden-Portable-*-win-x64.exe` | Zero-install single `.exe` — double-click and run anywhere |
| **Linux** (x64) | `Agent-Warden-*-linux-x86_64.AppImage` | Single-file portable app (`chmod +x` and run) |

> **First-launch tip (open-source unsigned builds):**
> - **macOS**: After dragging `Agent Warden.app` into `Applications`, right-click → **Open** (or run `xattr -cr "/Applications/Agent Warden.app"` once in Terminal if macOS Gatekeeper blocks it).
> - **Windows**: If SmartScreen shows *"Windows protected your PC"*, click **More info → Run anyway**.

### Option 2 · Run from Source / Local CLI (Node.js 22.13+)

Requires Node.js 22.13+ (24 LTS recommended) and `pnpm`:

```bash
git clone https://github.com/mockleaf/agent-warden.git
cd agent-warden
pnpm install

pnpm run desktop                       # native desktop window + menu-bar / tray icon
pnpm start                             # local web dashboard at http://127.0.0.1:4789
node dist-server/cli/warden.js status  # instant one-shot terminal summary
```

## Features

- **Zero-config scan across 30+ AI coding tools** — `Claude Code` (including sub-agents), `OpenAI Codex` (with forked rollout deduplication), `Antigravity / Gemini`, `Cursor`, `OpenCode` (consistent SQLite snapshot reader), `GitHub Copilot`, `Cline / Kilo / Roo`, `CodeBuddy`, `Qoder`, `Qwen Code`, `ZCode`, `Kimi`, `Trae`, `Grok`, `Devin`, `Factory Droid`, `Kiro`, `Rovo`, `OMP`, `Pi`, `OpenClaw`, `Hermes`, `Goose`, `Continue`, `Aider`, and more — with per-vendor & per-tool toggle switches and time-window filtering (`Today / 7D / 14D / 30D / All Time`).
- **Runaway loop breaker**: trips when the same tool is called with identical functional arguments N times in a row (default 3; preserves exact code/content whitespace, ignores harmless polling tools, and resets cleanly when manually approved).
- **Secret & credential shield**: blocks `Read` / `Grep` / shell / patch access to `.env*`, SSH keys, `auth.json`, `~/.aws/credentials`, `~/.kube/config`, `.npmrc`, `*.pem`, and redacts API keys, database URLs, structured JSON secrets, and PEM blocks in `O(N)` time on-device before anything is rendered.
- **Linear-time (`O(N)`) Shell + JS/TS Code-Mode security engine**:
  - **Shell scanner**: catches `rm -rf` / `rm ./dist -rf`, line continuations, `git reset --hard`, `git push --force` / `+main` (while allowing `--force-with-lease`), `DROP/TRUNCATE`, `chmod -R 777`, `mkfs`/`dd`, `xargs` / `find -exec`, process substitution, and nested `bash -lc "..."` / `"$(...)"` — without false positives on `git commit -m` or code strings.
  - **JS/TS Code-Mode inspector**: tracks sequential variable assignments, closures, loop back-edges, destructuring, `eval` / `Function` / `node:vm`, dynamic `import()` / `createRequire`, and `.bind`/`.call`/`.apply` inside sandboxed code-execution tools (`js_repl` / `exec_command` / `write_stdin`) without flagging example snippets inside strings or TypeScript type declarations.
- **15-second hold-to-approve modal**: pauses the agent tool call with a live countdown (auto-blocks on timeout or `Ctrl+C` disconnect), or switch to fully automatic blocking.
- **Shareable Retina report card**, with workspace names masked by default (`Workspace #1 · #2 · #3`).
- **System / Light / Dark theme & full-screen adaptive layout**, plus instant **English / 简体中文** toggle.

> [!NOTE]
> Costs are **estimates**, not invoices. Built-in per-model rates are rough defaults. Override them anytime in `~/.agent-warden/pricing.json` (hot-reloaded on next rescan):
>
> ```json
> { "rules": [ { "match": "gpt-6", "inputPerMillion": 2, "cachedInputPerMillion": 0.5, "outputPerMillion": 8, "contextWindow": 400000 } ] }
> ```
>
> `match` is a case-insensitive substring of the model name; the first matching rule wins.

## Export session usage

```bash
node dist-server/cli/warden.js export --format csv > sessions.csv
node dist-server/cli/warden.js export --format json --plain-projects > sessions.json
```

The export runs locally and writes one row per session for all enabled providers, including sessions beyond the dashboard's 1,500-row limit. Projects appear as `Workspace #1`, `Workspace #2`, etc. within each export. Use `--plain-projects` to include project names. Both formats omit paths, session IDs, titles and risk details. See [working with session exports](docs/session-export.md) for field definitions and offline examples.

## Connect Real-Time Guardrails (`PreToolUse`)

Open the **Live Firewall** tab and click **1-Click Connect** next to any detected agent — Agent Warden automatically backs up your original config (`.warden.bak`, preserving dotfile symlinks) and merges only its own fail-safe `PreToolUse` entry:

| Agent | Config file | Extra step |
| :--- | :--- | :--- |
| **Claude Code** | `~/.claude/settings.json` | — |
| **OpenAI Codex** | `~/.codex/hooks.json` | Run `/hooks` in Codex to approve the new hook |
| **Qwen Code** | `~/.qwen/settings.json` | — |
| **Factory Droid** | `~/.factory/settings.json` | — |
| **CodeBuddy** | `~/.codebuddy/settings.json` | — |
| **Qoder** | `~/.qoder/settings.json` | — |

All targets use the standard `PreToolUse` command hook protocol (`exit 2` + `stderr` reason on block) with self-checking binary guards (`if [ -x ... ]`). Even if Agent Warden is closed or uninstalled, the hook **fails open** (`exit 0`), so it never stalls your terminal workflow. Want to test without touching configs? Use the **1-Click Live Firewall Playground** in the UI.

## Privacy & Security

- **100% On-Device**: binds exclusively to `127.0.0.1` with strict `Host`, `Origin`, `Sec-Fetch-Site`, and `Content-Security-Policy` (`default-src 'self'`) guards.
- **Read-Only Telemetry**: agent transcripts and SQLite databases are read locally, never modified or uploaded anywhere.
- **Restricted Config Permissions**: `~/.agent-warden/` files and `.warden.bak` backups are written with `0600` user-only permissions.

## Architecture

- `src/server/services/` — `SessionScannerService`, `ClaudeLogParser`, `CodexLogParser`, `CodexSessionAssembler`, `AntigravityLogParser`, `MultiAgentLogParser`, `SqliteSessionParser`, `PricingCalculator`, `RiskDetector`, `CodeModeInspector`, `FirewallService`, `HookInstallerService`, `SessionRiskTracker`, `RuntimeSecurityHelper`
- `src/server/controllers/` — thin loopback HTTP + Server-Sent Events controller
- `src/cli/` — zero-dependency `agent-warden` / `warden` CLI (`serve`, `hook`, `status`, `export`)
- `electron/` — native desktop shell, tray ticker, and instant intercept window popup
- `src/client/` — React 19 + Tailwind CSS v4 dashboard

## Development

```bash
pnpm test          # strict TypeScript build + unit & integration tests
pnpm run dev       # backend + Vite hot reload
pnpm run dist      # package native desktop installer locally
```

## License

[MIT](./LICENSE)
