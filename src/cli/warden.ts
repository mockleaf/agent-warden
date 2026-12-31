#!/usr/bin/env node
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { WardenServer } from '../server/WardenServer.js';
import { FirewallService } from '../server/services/FirewallService.js';
import { SessionScannerService } from '../server/services/SessionScannerService.js';
import { HookRunner } from './HookRunner.js';
import { exportSessionUsage } from './SessionExport.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(currentDir, '..', '..');

/**
 * 跨平台安全打开本地浏览器（采用 execFile 参数数组避免命令拼接风险，支持 macOS / Windows / Linux）
 */
function openBrowserCrossPlatform(url: string): void {
  if (process.platform === 'darwin') {
    execFile('open', [url]);
  } else if (process.platform === 'win32') {
    execFile('cmd', ['/c', 'start', '', url]);
  } else {
    execFile('xdg-open', [url]);
  }
}

/**
 * Warden 命令行入口：支持 `serve`（启动可视化雷达）、`hook`（工具执行前拦截）、`status`（终端速览）、`export`（导出用量）
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const subcommand = args[0] || 'serve';
  const rawPort = process.env.WARDEN_PORT ? Number(process.env.WARDEN_PORT) : undefined;
  const explicitPort =
    rawPort !== undefined && Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : undefined;

  if (subcommand === 'hook') {
    const code = await HookRunner.runFromStdin(explicitPort);
    process.exit(code);
  }

  if (subcommand === 'export') {
    let format: string | undefined;
    let plainProjects: boolean | undefined;
    try {
      const { values } = parseArgs({
        args: args.slice(1),
        options: { format: { type: 'string' }, 'plain-projects': { type: 'boolean' } },
      });
      format = values.format;
      plainProjects = values['plain-projects'];
    } catch {
      // 无效参数与缺失格式统一输出用法，不污染重定向的 stdout。
    }
    if (format !== 'csv' && format !== 'json') {
      console.error('Usage: agent-warden export --format csv|json [--plain-projects]');
      process.exitCode = 1;
      return;
    }
    const { sessions, oversizedCount } = new SessionScannerService().scanSessions(new FirewallService().getPolicy());
    if (oversizedCount) console.error(`Skipped ${oversizedCount} oversized session file(s).`);
    process.stdout.write(exportSessionUsage(sessions, format, plainProjects));
    return;
  }

  if (subcommand === 'status') {
    const scanner = new SessionScannerService();
    const firewall = new FirewallService();
    const snap = scanner.buildSnapshot(
      firewall.getPolicy(),
      firewall.getInterceptEvents(),
      firewall.buildHookSnippets(projectRoot)
    );
    console.log(`\n🛡️  Agent Warden — 本地 AI 安全与账单速览`);
    console.log(`────────────────────────────────────────────`);
    console.log(`已扫描本地会话 : ${snap.totals.sessionCount} 个 (${snap.totals.activeSessionCount} 个近期活跃)`);
    console.log(`估算等价消耗   : $${snap.totals.estimatedCostUsd.toFixed(2)} USD（内置估算单价，可在 ~/.agent-warden/pricing.json 自定义）`);
    console.log(`缓存命中省下   : $${snap.totals.cacheSavedUsd.toFixed(2)} USD`);
    console.log(
      `发现风险项     : 死循环 ${snap.totals.loopCount} 次 | 敏感凭证 ${snap.totals.secretAccessCount} 次 | 高危命令 ${snap.totals.dangerousCommandCount} 次\n`
    );
    return;
  }

  const server = new WardenServer(projectRoot);
  const preferredPort = explicitPort ?? 4789;
  const actualPort = await server.start(preferredPort, true, true);
  const url = `http://127.0.0.1:${actualPort}`;
  console.log(`🛡️  Agent Warden 已启动: ${url}`);

  // Ctrl+C 或被终止时清理运行态文件，避免钩子读到失效端口
  const shutdown = () => {
    void server.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  if (!args.includes('--no-open')) {
    openBrowserCrossPlatform(url);
  }
}

void main();
