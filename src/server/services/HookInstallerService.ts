import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HookTargetStatus } from '../../shared/types.js';
import { FirewallService } from './FirewallService.js';

export type HookInstallTarget = 'claude' | 'codex';

export interface HookMutationResult {
  ok: boolean;
  error?: string;
  targets: Record<HookInstallTarget, HookTargetStatus>;
}

interface HookEntryRecord {
  type?: unknown;
  command?: unknown;
  timeout?: unknown;
  [key: string]: unknown;
}

interface HookGroupRecord {
  matcher?: unknown;
  hooks?: unknown;
  [key: string]: unknown;
}

/**
 * 一键接入与移除 AI 客户端 PreToolUse 钩子的业务服务：
 * - 修改前自动备份原配置文件（.warden.bak），仅增删改 Warden 自身的钩子项，完整保留用户的其他配置；
 * - 生成自带存在性校验的失败放行命令（即使卸载桌面应用或清理便携版临时目录，也绝不阻塞用户终端）；
 * - 支持应用搬迁（如从下载目录拖入 Applications）或升级后启动时自动静默修正旧路径。
 */
export class HookInstallerService {
  private static readonly CLAUDE_MATCHER = 'Bash|Read|Edit|MultiEdit|Write|NotebookEdit';
  private static readonly HOOK_TIMEOUT_SEC = 30;
  private readonly homeDir: string;

  constructor(homeDir = os.homedir()) {
    this.homeDir = homeDir;
  }

  /**
   * 判断一条钩子命令是否属于 Agent Warden（兼容手动粘贴版与一键接入防卸载版）
   */
  public static isWardenHookCommand(command: unknown): boolean {
    return typeof command === 'string' && /[\\/]warden\.js['"]?\s+hook(?:\s|;|"|'|\)|$)/i.test(command);
  }

  /**
   * 构造带二进制存在性自检的失败放行钩子命令：
   * 若用户日后直接把桌面应用拖进废纸篓或删除了便携版单文件，钩子会在 1ms 内静默返回退出码 0 放行，不会报错卡住 AI 工具
   */
  public static buildFailSafeHookCommand(
    execBin: string,
    cliScript: string,
    isElectronRuntime: boolean,
    platform: NodeJS.Platform
  ): string {
    const coreCmd = FirewallService.formatHookCommand(execBin, cliScript, isElectronRuntime, platform);
    if (platform === 'win32') {
      if (!isElectronRuntime) {
        return `cmd /d /s /c "if exist "${execBin}" if exist "${cliScript}" "${execBin}" "${cliScript}" hook"`;
      }
      return `cmd /d /s /c "if exist "${execBin}" if exist "${cliScript}" (set "ELECTRON_RUN_AS_NODE=1" && "${execBin}" "${cliScript}" hook)"`;
    }
    const qExec = `'${execBin.replace(/'/g, `'\\''`)}'`;
    const qCli = `'${cliScript.replace(/'/g, `'\\''`)}'`;
    return `if [ -x ${qExec} ] && [ -f ${qCli} ]; then ${coreCmd}; fi`;
  }

  /**
   * 查询 Claude Code 与 OpenAI Codex 当前的钩子接入状态
   */
  public getStatusMap(): Record<HookInstallTarget, HookTargetStatus> {
    return {
      claude: this.inspectTarget('claude'),
      codex: this.inspectTarget('codex'),
    };
  }

  /**
   * 一键将 Warden 实时防护钩子安全合并写入指定客户端配置文件
   */
  public install(target: HookInstallTarget, failSafeCommand: string): HookMutationResult {
    const meta = this.getTargetPaths(target);
    const loaded = this.readExistingJsonObject(meta.configFile);
    if (!loaded.ok) {
      return { ok: false, error: loaded.error, targets: this.getStatusMap() };
    }

    const root = loaded.data;
    const hooksObj =
      root.hooks && typeof root.hooks === 'object' && !Array.isArray(root.hooks)
        ? ({ ...(root.hooks as Record<string, unknown>) } as Record<string, unknown>)
        : {};
    const preList = Array.isArray(hooksObj.PreToolUse) ? [...(hooksObj.PreToolUse as unknown[])] : [];

    let updatedInPlace = false;
    const nextPreList = preList.map((groupRaw) => {
      if (!groupRaw || typeof groupRaw !== 'object' || Array.isArray(groupRaw)) {
        return groupRaw;
      }
      const group = { ...(groupRaw as HookGroupRecord) };
      if (!Array.isArray(group.hooks)) {
        return group;
      }
      const nextHooks = group.hooks.map((entryRaw) => {
        if (entryRaw && typeof entryRaw === 'object' && !Array.isArray(entryRaw)) {
          const entry = entryRaw as HookEntryRecord;
          if (HookInstallerService.isWardenHookCommand(entry.command)) {
            updatedInPlace = true;
            return {
              ...entry,
              type: 'command',
              command: failSafeCommand,
              timeout: HookInstallerService.HOOK_TIMEOUT_SEC,
            };
          }
        }
        return entryRaw;
      });
      group.hooks = nextHooks;
      if (updatedInPlace && target === 'claude' && !group.matcher) {
        group.matcher = HookInstallerService.CLAUDE_MATCHER;
      }
      return group;
    });

    if (!updatedInPlace) {
      const newEntry = {
        type: 'command',
        command: failSafeCommand,
        timeout: HookInstallerService.HOOK_TIMEOUT_SEC,
      };
      const newGroup =
        target === 'claude'
          ? { matcher: HookInstallerService.CLAUDE_MATCHER, hooks: [newEntry] }
          : { hooks: [newEntry] };
      nextPreList.push(newGroup);
    }

    hooksObj.PreToolUse = nextPreList;
    root.hooks = hooksObj;

    const writeErr = this.backupAndWriteJson(meta.dirPath, meta.configFile, root, loaded.existed);
    if (writeErr) {
      return { ok: false, error: writeErr, targets: this.getStatusMap() };
    }
    return { ok: true, targets: this.getStatusMap() };
  }

  /**
   * 一键从指定客户端配置文件中移除 Warden 钩子，完整保留用户的其他配置与钩子
   */
  public uninstall(target: HookInstallTarget): HookMutationResult {
    const meta = this.getTargetPaths(target);
    if (!fs.existsSync(meta.configFile)) {
      return { ok: true, targets: this.getStatusMap() };
    }

    const loaded = this.readExistingJsonObject(meta.configFile);
    if (!loaded.ok) {
      return { ok: false, error: loaded.error, targets: this.getStatusMap() };
    }

    const root = loaded.data;
    if (!root.hooks || typeof root.hooks !== 'object' || Array.isArray(root.hooks)) {
      return { ok: true, targets: this.getStatusMap() };
    }

    const hooksObj = { ...(root.hooks as Record<string, unknown>) };
    if (Array.isArray(hooksObj.PreToolUse)) {
      const cleanedGroups: unknown[] = [];
      for (const groupRaw of hooksObj.PreToolUse as unknown[]) {
        if (!groupRaw || typeof groupRaw !== 'object' || Array.isArray(groupRaw)) {
          cleanedGroups.push(groupRaw);
          continue;
        }
        const group = { ...(groupRaw as HookGroupRecord) };
        if (!Array.isArray(group.hooks)) {
          cleanedGroups.push(group);
          continue;
        }
        const remainingHooks = group.hooks.filter(
          (entry) =>
            !(entry && typeof entry === 'object' && HookInstallerService.isWardenHookCommand((entry as HookEntryRecord).command))
        );
        if (remainingHooks.length > 0) {
          group.hooks = remainingHooks;
          cleanedGroups.push(group);
        }
      }

      if (cleanedGroups.length > 0) {
        hooksObj.PreToolUse = cleanedGroups;
      } else {
        delete hooksObj.PreToolUse;
      }
    }

    if (Object.keys(hooksObj).length > 0) {
      root.hooks = hooksObj;
    } else {
      delete root.hooks;
    }

    const writeErr = this.backupAndWriteJson(meta.dirPath, meta.configFile, root, true);
    if (writeErr) {
      return { ok: false, error: writeErr, targets: this.getStatusMap() };
    }
    return { ok: true, targets: this.getStatusMap() };
  }

  /**
   * 应用启动自愈：若用户此前已安装过 Warden 钩子，但移动了安装包位置或重开了便携版，自动将命令修正为最新有效路径
   */
  public autoRepairIfInstalled(failSafeCommand: string): void {
    for (const target of ['claude', 'codex'] as const) {
      const meta = this.getTargetPaths(target);
      if (!fs.existsSync(meta.configFile)) {
        continue;
      }
      const existingCmd = this.findInstalledWardenCommand(meta.configFile);
      if (existingCmd && existingCmd !== failSafeCommand) {
        this.install(target, failSafeCommand);
      }
    }
  }

  private inspectTarget(target: HookInstallTarget): HookTargetStatus {
    const meta = this.getTargetPaths(target);
    const agentDetected = fs.existsSync(meta.dirPath);
    const installed = Boolean(this.findInstalledWardenCommand(meta.configFile));
    return {
      target,
      displayPath: meta.displayPath,
      agentDetected,
      installed,
    };
  }

  private findInstalledWardenCommand(configFile: string): string | null {
    if (!fs.existsSync(configFile)) {
      return null;
    }
    const loaded = this.readExistingJsonObject(configFile);
    if (!loaded.ok) {
      return null;
    }
    const hooksObj = loaded.data.hooks;
    if (!hooksObj || typeof hooksObj !== 'object' || Array.isArray(hooksObj)) {
      return null;
    }
    const preList = (hooksObj as Record<string, unknown>).PreToolUse;
    if (!Array.isArray(preList)) {
      return null;
    }
    for (const groupRaw of preList) {
      if (!groupRaw || typeof groupRaw !== 'object' || Array.isArray(groupRaw)) {
        continue;
      }
      const hooks = (groupRaw as HookGroupRecord).hooks;
      if (!Array.isArray(hooks)) {
        continue;
      }
      for (const entryRaw of hooks) {
        if (entryRaw && typeof entryRaw === 'object' && !Array.isArray(entryRaw)) {
          const cmd = (entryRaw as HookEntryRecord).command;
          if (HookInstallerService.isWardenHookCommand(cmd)) {
            return cmd as string;
          }
        }
      }
    }
    return null;
  }

  private getTargetPaths(target: HookInstallTarget): { dirPath: string; configFile: string; displayPath: string } {
    if (target === 'claude') {
      const dirPath = path.join(this.homeDir, '.claude');
      return {
        dirPath,
        configFile: path.join(dirPath, 'settings.json'),
        displayPath: '~/.claude/settings.json',
      };
    }
    const dirPath = path.join(this.homeDir, '.codex');
    return {
      dirPath,
      configFile: path.join(dirPath, 'hooks.json'),
      displayPath: '~/.codex/hooks.json',
    };
  }

  private readExistingJsonObject(
    filePath: string
  ): { ok: true; data: Record<string, unknown>; existed: boolean } | { ok: false; error: string } {
    if (!fs.existsSync(filePath)) {
      return { ok: true, data: {}, existed: false };
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw) {
        return { ok: true, data: {}, existed: true };
      }
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: '目标配置文件顶层不是 JSON 对象，已放弃修改以保护现有配置' };
      }
      return { ok: true, data: { ...(parsed as Record<string, unknown>) }, existed: true };
    } catch {
      return { ok: false, error: '目标配置文件存在 JSON 语法错误，已放弃修改以保护现有配置' };
    }
  }

  private backupAndWriteJson(
    dirPath: string,
    configFile: string,
    data: Record<string, unknown>,
    existed: boolean
  ): string | null {
    try {
      fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
      if (existed && fs.existsSync(configFile)) {
        fs.copyFileSync(configFile, `${configFile}.warden.bak`);
        try {
          fs.chmodSync(`${configFile}.warden.bak`, 0o600);
        } catch {
          // Windows 文件系统忽略 POSIX 权限位异常
        }
      }
      const tmpFile = `${configFile}.warden.tmp`;
      fs.writeFileSync(tmpFile, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, configFile);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : '写入配置文件失败';
    }
  }
}
