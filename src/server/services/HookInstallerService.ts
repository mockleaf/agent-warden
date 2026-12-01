import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getHookMatcherForTarget,
  HOOK_SUPPORTED_PROVIDERS,
  HookSupportedProvider,
  KNOWN_WARDEN_HOOK_MATCHERS,
} from '../../shared/agentCatalog.js';
import { HookTargetStatus } from '../../shared/types.js';
import { FirewallService } from './FirewallService.js';
import { AgentPaths } from './AgentPaths.js';

export type HookInstallTarget = HookSupportedProvider;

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
 * - 首次修改前备份原配置文件（.warden.bak，不覆盖已有初始干净备份），仅增删改 Warden 自身的钩子项并自动去重；
 * - 保留符号链接 dotfiles 的真实指向（realpathSync），不把软链接替换为普通文件；
 * - 生成自带存在性校验的失败放行命令（即使卸载桌面应用或清理便携版临时目录，也绝不阻塞用户终端）。
 */
export class HookInstallerService {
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
   * 构造带二进制存在性自检的失败放行钩子命令
   */
  public static buildFailSafeHookCommand(
    execBin: string,
    cliScript: string,
    isElectronRuntime: boolean,
    platform: NodeJS.Platform
  ): string {
    const coreCmd = FirewallService.formatHookCommand(execBin, cliScript, isElectronRuntime, platform);
    if (platform === 'win32') {
      const safeExec = execBin.replace(/%/g, '%%');
      const safeCli = cliScript.replace(/%/g, '%%');
      if (!isElectronRuntime) {
        return `cmd /d /s /c "if exist "${safeExec}" if exist "${safeCli}" "${safeExec}" "${safeCli}" hook"`;
      }
      return `cmd /d /s /c "if exist "${safeExec}" if exist "${safeCli}" (set "ELECTRON_RUN_AS_NODE=1" && "${safeExec}" "${safeCli}" hook)"`;
    }
    const qExec = FirewallService.quotePosixArg(execBin);
    const qCli = FirewallService.quotePosixArg(cliScript);
    return `if [ -x ${qExec} ] && [ -f ${qCli} ]; then ${coreCmd}; fi`;
  }

  /**
   * 查询所有支持 PreToolUse 钩子的客户端当前接入状态
   */
  public getStatusMap(): Record<HookInstallTarget, HookTargetStatus> {
    const out = {} as Record<HookInstallTarget, HookTargetStatus>;
    for (const target of HOOK_SUPPORTED_PROVIDERS) {
      out[target] = this.inspectTarget(target);
    }
    return out;
  }

  /**
   * 一键将 Warden 实时防护钩子安全合并写入指定客户端配置文件（若存在多条重复 Warden 钩子则自动收敛为单条）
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

    let keptPrimaryWarden = false;
    const nextPreList: unknown[] = [];

    for (const groupRaw of preList) {
      if (!groupRaw || typeof groupRaw !== 'object' || Array.isArray(groupRaw)) {
        nextPreList.push(groupRaw);
        continue;
      }
      const group = { ...(groupRaw as HookGroupRecord) };
      if (!Array.isArray(group.hooks)) {
        nextPreList.push(group);
        continue;
      }

      let updatedInThisGroup = false;
      const nextHooks: unknown[] = [];
      for (const entryRaw of group.hooks) {
        if (entryRaw && typeof entryRaw === 'object' && !Array.isArray(entryRaw)) {
          const entry = entryRaw as HookEntryRecord;
          if (HookInstallerService.isWardenHookCommand(entry.command)) {
            if (!keptPrimaryWarden) {
              keptPrimaryWarden = true;
              updatedInThisGroup = true;
              nextHooks.push({
                ...entry,
                type: 'command',
                command: failSafeCommand,
                timeout: HookInstallerService.HOOK_TIMEOUT_SEC,
              });
            }
            // 已保留首条 Warden 钩子时自动丢弃后续重复项，防止单次工具调用重复触发两次 hook
            continue;
          }
        }
        nextHooks.push(entryRaw);
      }

      if (nextHooks.length === 0) {
        continue;
      }

      group.hooks = nextHooks;
      const onlyWardenInGroup = nextHooks.every(
        (item) =>
          Boolean(item && typeof item === 'object' && !Array.isArray(item)) &&
          HookInstallerService.isWardenHookCommand((item as HookEntryRecord).command)
      );
      const expectedMatcher = getHookMatcherForTarget(target);
      const isMissingOrWardenDefaultMatcher =
        !group.matcher || (typeof group.matcher === 'string' && KNOWN_WARDEN_HOOK_MATCHERS.has(group.matcher));
      if (updatedInThisGroup && onlyWardenInGroup && expectedMatcher && isMissingOrWardenDefaultMatcher) {
        group.matcher = expectedMatcher;
      }
      nextPreList.push(group);
    }

    if (!keptPrimaryWarden) {
      const newEntry = {
        type: 'command',
        command: failSafeCommand,
        timeout: HookInstallerService.HOOK_TIMEOUT_SEC,
      };
      const expectedMatcher = getHookMatcherForTarget(target);
      const newGroup = expectedMatcher ? { matcher: expectedMatcher, hooks: [newEntry] } : { hooks: [newEntry] };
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
   * 一键从指定客户端配置文件中移除 Warden 钩子，若原本未安装则不重写文件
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

    let removedAny = false;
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
        const remainingHooks = group.hooks.filter((entry) => {
          const isWarden = Boolean(
            entry && typeof entry === 'object' && HookInstallerService.isWardenHookCommand((entry as HookEntryRecord).command)
          );
          if (isWarden) removedAny = true;
          return !isWarden;
        });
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

    if (!removedAny) {
      return { ok: true, targets: this.getStatusMap() };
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
   * 应用启动自愈：若已安装的钩子路径迁移、存在重复项或仍为旧版默认 matcher，自动平滑升级与去重
   */
  public autoRepairIfInstalled(failSafeCommand: string): void {
    for (const target of HOOK_SUPPORTED_PROVIDERS) {
      const meta = this.getTargetPaths(target);
      if (!fs.existsSync(meta.configFile)) {
        continue;
      }
      const installed = this.findInstalledWardenInfo(meta.configFile, failSafeCommand);
      if (!installed) {
        continue;
      }
      const expectedMatcher = getHookMatcherForTarget(target);
      const needsMatcherUpgrade =
        Boolean(expectedMatcher) &&
        installed.onlyWardenInGroup &&
        installed.matcher !== expectedMatcher &&
        (!installed.matcher || KNOWN_WARDEN_HOOK_MATCHERS.has(installed.matcher));
      if (installed.hasMismatchCommand || installed.totalWardenCount > 1 || needsMatcherUpgrade) {
        this.install(target, failSafeCommand);
      }
    }
  }

  private inspectTarget(target: HookInstallTarget): HookTargetStatus {
    const meta = this.getTargetPaths(target);
    const agentDetected = fs.existsSync(meta.dirPath);
    const installed = Boolean(this.findInstalledWardenInfo(meta.configFile));
    return {
      target,
      displayPath: meta.displayPath,
      agentDetected,
      installed,
    };
  }

  private findInstalledWardenInfo(
    configFile: string,
    expectedCommand?: string
  ): {
    command: string;
    matcher?: string;
    onlyWardenInGroup: boolean;
    totalWardenCount: number;
    hasMismatchCommand: boolean;
  } | null {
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

    let firstCommand: string | null = null;
    let firstMatcher: string | undefined;
    let firstOnlyWarden = false;
    let totalWardenCount = 0;
    let hasMismatchCommand = false;

    for (const groupRaw of preList) {
      if (!groupRaw || typeof groupRaw !== 'object' || Array.isArray(groupRaw)) {
        continue;
      }
      const groupObj = groupRaw as HookGroupRecord;
      const hooks = groupObj.hooks;
      if (!Array.isArray(hooks)) {
        continue;
      }
      for (const entryRaw of hooks) {
        if (entryRaw && typeof entryRaw === 'object' && !Array.isArray(entryRaw)) {
          const cmd = (entryRaw as HookEntryRecord).command;
          if (HookInstallerService.isWardenHookCommand(cmd)) {
            totalWardenCount += 1;
            const cmdStr = cmd as string;
            if (expectedCommand !== undefined && cmdStr !== expectedCommand) {
              hasMismatchCommand = true;
            }
            if (firstCommand === null) {
              firstCommand = cmdStr;
              firstMatcher = typeof groupObj.matcher === 'string' ? groupObj.matcher : undefined;
              firstOnlyWarden = hooks.every(
                (h) =>
                  Boolean(h && typeof h === 'object' && !Array.isArray(h)) &&
                  HookInstallerService.isWardenHookCommand((h as HookEntryRecord).command)
              );
            } else if (cmdStr !== firstCommand) {
              hasMismatchCommand = true;
            }
          }
        }
      }
    }

    if (firstCommand === null) {
      return null;
    }
    return {
      command: firstCommand,
      matcher: firstMatcher,
      onlyWardenInGroup: firstOnlyWarden,
      totalWardenCount,
      hasMismatchCommand,
    };
  }

  private getTargetPaths(target: HookInstallTarget): { dirPath: string; configFile: string; displayPath: string } {
    switch (target) {
      case 'codex': {
        const dirPath = AgentPaths.codexHome(this.homeDir);
        const configFile = path.join(dirPath, 'hooks.json');
        return { dirPath, configFile, displayPath: dirPath === path.join(this.homeDir, '.codex') ? '~/.codex/hooks.json' : configFile };
      }
      case 'codebuddy': {
        const dirPath = path.join(this.homeDir, '.codebuddy');
        return { dirPath, configFile: path.join(dirPath, 'settings.json'), displayPath: '~/.codebuddy/settings.json' };
      }
      case 'qoder': {
        const dirPath = path.join(this.homeDir, '.qoder');
        return { dirPath, configFile: path.join(dirPath, 'settings.json'), displayPath: '~/.qoder/settings.json' };
      }
      case 'qwen-code': {
        const dirPath = path.join(this.homeDir, '.qwen');
        return { dirPath, configFile: path.join(dirPath, 'settings.json'), displayPath: '~/.qwen/settings.json' };
      }
      case 'droid': {
        const dirPath = path.join(this.homeDir, '.factory');
        return { dirPath, configFile: path.join(dirPath, 'settings.json'), displayPath: '~/.factory/settings.json' };
      }
      case 'claude':
      default: {
        const dirPath = path.join(this.homeDir, '.claude');
        return { dirPath, configFile: path.join(dirPath, 'settings.json'), displayPath: '~/.claude/settings.json' };
      }
    }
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
        return {
          ok: false,
          error: '目标配置文件顶层不是 JSON 对象，已放弃修改以保护现有配置 / Target config root is not a JSON object',
        };
      }
      return { ok: true, data: { ...(parsed as Record<string, unknown>) }, existed: true };
    } catch {
      return {
        ok: false,
        error: '目标配置文件存在 JSON 语法错误，已放弃修改以保护现有配置 / Target config has invalid JSON syntax',
      };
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
      let realTarget = configFile;
      if (existed && fs.existsSync(configFile)) {
        try {
          realTarget = fs.realpathSync(configFile);
        } catch {
          realTarget = configFile;
        }
        const bakPath = `${configFile}.warden.bak`;
        // 仅在首次创建备份时写入 .warden.bak，防止后续升级或卸载覆盖掉用户的初始干净备份
        if (!fs.existsSync(bakPath)) {
          fs.copyFileSync(realTarget, bakPath);
          try {
            fs.chmodSync(bakPath, 0o600);
          } catch {
            // Windows 文件系统忽略 POSIX 权限位异常
          }
        }
      }
      const tmpFile = `${realTarget}.warden.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpFile, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, realTarget);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : '写入配置文件失败 / Failed to write config file';
    }
  }
}
