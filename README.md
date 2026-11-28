# 🛡️ Agent Warden

**The local flight recorder, token cost radar & runaway firewall for AI coding agents.**

English | [简体中文](./README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](./LICENSE)
[![Local-First](https://img.shields.io/badge/Privacy-100%25%20On--Device-38bdf8.svg)](#)
[![Agents](https://img.shields.io/badge/Supports-Codex%20%7C%20Claude%20Code%20%7C%20Antigravity-f59e0b.svg)](#)

Running multiple autonomous coding agents in parallel (via **Orca**, **T3 Code**, **Claude Code**, **OpenAI Codex**, or **Antigravity**) feels like magic—until one background agent gets stuck in an infinite test-retry loop burning `$40` of tokens, reads your `.env` production secrets, or executes `rm -rf`.

**Agent Warden** is the missing **Activity Monitor + Little Snitch Firewall** for your local AI agent fleet. Zero cloud accounts, zero telemetry—open it and see your entire local AI footprint in **under 50ms**.

---

## ✨ Why Agent Warden?

| Capability | Raw CLI Agents | Multi-Agent IDEs (Orca / T3 Code) | 🛡️ **Agent Warden** |
| :--- | :---: | :---: | :---: |
| **Zero-Config Historical Spend & Cache Savings** | ❌ | Partial | ✅ Instant across Codex, Claude & Gemini |
| **Runaway Retry Loop Circuit Breaker** | ❌ | ❌ | ✅ Auto-trips on N identical failing calls |
| **`.env` & Private Key Exfiltration Shield** | ❌ | ❌ | ✅ Blocks & redacts secrets locally |
| **Destructive Shell Blocker (`rm -rf`, `DROP`)** | Manual prompts | Manual prompts | ✅ Live Hold-to-Approve or Auto-Block |
| **1-Click Shareable Telemetry Card** | ❌ | ❌ | ✅ Retina PNG export for X / Reddit |

---

## 🚀 Quick Start (Zero Config)

Clone and run locally in seconds—no database, Docker, or API keys required:

```bash
git clone https://github.com/yeyongjian1/agent-warden.git
cd agent-warden
pnpm install

# Option A: Launch as a Native Desktop + Menu Bar App (Electron)
pnpm run desktop

# Option B: Launch Local Web Radar + Guardrail Daemon
pnpm start

# Option C: Quick CLI Terminal Summary
pnpm run build:server && node dist-server/cli/warden.js status
```

The moment Agent Warden starts, it automatically indexes your existing local transcripts (`~/.codex`, `~/.claude`, `~/.gemini/antigravity`) strictly on `127.0.0.1` without sending a single byte off your machine.

---

## 🔒 Connect Real-Time `PreToolUse` Guardrails

Open the **Live Firewall** tab inside Agent Warden to copy your ready-to-use `PreToolUse` hook snippet for **Claude Code** (`~/.claude/settings.json`) or **OpenAI Codex** (`~/.codex/hooks.json`), or try the **1-Click Live Firewall Playground** right in the UI!

---

## 🧱 Clean Architecture

- `src/server/services/` — Pure domain services (`PricingCalculator`, `RiskDetector`, `CodexLogParser`, `ClaudeLogParser`, `AntigravityLogParser`, `SessionScannerService`, `FirewallService`)
- `src/server/controllers/` — Thin `127.0.0.1` HTTP + Server-Sent Events (SSE) controller
- `src/cli/` — `warden` CLI (`serve`, `hook`, `status`)
- `electron/` — Native macOS Menu Bar tray (`🛡️ $XX.XX`) & desktop window shell
- `src/client/` — React 19 + Tailwind v4 dark telemetry UI & Retina Canvas report generator

## 📄 License

MIT © Agent Warden Contributors
