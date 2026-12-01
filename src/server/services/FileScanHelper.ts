import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { SessionDailyBucket } from '../../shared/types.js';
import { RiskDetector } from './RiskDetector.js';

export interface JsonLinesReadResult {
  rows: Record<string, unknown>[];
  truncated: boolean;
}

export interface StreamJsonLinesResult {
  rowCount: number;
  truncated: boolean;
}

/**
 * 文件扫描与路径格式化通用工具类，供各家 AI 日志解析器复用
 */
export class FileScanHelper {
  // 单个日志文件直接全量读取的安全阈值（16MB），超出则启用首尾分片读取防内存溢出
  private static readonly DIRECT_READ_LIMIT_BYTES = 16 * 1024 * 1024;
  private static readonly HEAD_SLICE_BYTES = 2 * 1024 * 1024;
  private static readonly TAIL_SLICE_BYTES = 14 * 1024 * 1024;
  // 流式逐行聚合的最大扫描字节数（512MB）与单行最大安全长度（64M 字符，超出时严格丢弃至行尾并标记 truncated）
  private static readonly STREAM_SCAN_LIMIT_BYTES = 512 * 1024 * 1024;
  private static readonly STREAM_CHUNK_BYTES = 512 * 1024;
  private static readonly MAX_SINGLE_LINE_CHARS = 64 * 1024 * 1024;

  /**
   * 递归查找指定目录下的全部指定后缀文件（遇到无权限或不存在目录自动跳过）
   */
  public static collectFilesBySuffix(rootDir: string, suffix: string, maxDepth = 6): string[] {
    const results: string[] = [];
    if (!fs.existsSync(rootDir)) {
      return results;
    }

    const walk = (currentDir: string, depth: number): void => {
      if (depth > maxDepth) {
        return;
      }
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          walk(fullPath, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith(suffix)) {
          results.push(fullPath);
        }
      }
    };

    walk(rootDir, 0);
    return results;
  }

  /**
   * 安全且受内存上限保护地读取 JSONL 文件，同时返回是否发生了行数或体积截断。
   * skipLine 用于在解析前跳过用不到的大行（如工具输出），减少常驻内存与解析耗时。
   */
  public static readJsonLinesWithMeta(filePath: string, maxLines = 15_000, skipLine?: RegExp): JsonLinesReadResult {
    try {
      const stat = fs.statSync(filePath);
      if (stat.size === 0) {
        return { rows: [], truncated: false };
      }

      if (stat.size <= FileScanHelper.DIRECT_READ_LIMIT_BYTES) {
        const content = fs.readFileSync(filePath, 'utf8');
        const lines = content.split('\n');
        if (lines.length <= maxLines) {
          return { rows: FileScanHelper.parseLinesArray(lines, skipLine), truncated: false };
        }
        const headCount = Math.min(300, Math.floor(maxLines * 0.2));
        const tailCount = maxLines - headCount;
        const combined = [...lines.slice(0, headCount), ...lines.slice(lines.length - tailCount)];
        return { rows: FileScanHelper.parseLinesArray(combined, skipLine), truncated: true };
      }

      return {
        rows: FileScanHelper.readOversizedFileSlices(filePath, stat.size, maxLines, skipLine),
        truncated: true,
      };
    } catch {
      return { rows: [], truncated: false };
    }
  }

  /**
   * 兼容快捷入口：直接返回解析后的 JSON 行数组
   */
  public static readJsonLines(filePath: string, maxLines = 15_000): Record<string, unknown>[] {
    return FileScanHelper.readJsonLinesWithMeta(filePath, maxLines).rows;
  }

  /**
   * 固定 512KB 缓冲块流式逐行扫描 JSONL 文件：
   * 无 15,000 行截断上限，在恒定低内存下完整聚合数万至数十万行会话的每一笔 Token 用量
   */
  public static forEachJsonLine(
    filePath: string,
    onRow: (row: Record<string, unknown>) => void,
    skipLine?: RegExp,
    maxBytes = FileScanHelper.STREAM_SCAN_LIMIT_BYTES,
    maxSingleLineChars = FileScanHelper.MAX_SINGLE_LINE_CHARS
  ): StreamJsonLinesResult {
    try {
      const stat = fs.statSync(filePath, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.size === 0) {
        return { rowCount: 0, truncated: false };
      }

      const fd = fs.openSync(filePath, 'r');
      const buf = Buffer.allocUnsafe(Math.min(FileScanHelper.STREAM_CHUNK_BYTES, stat.size));
      const decoder = new StringDecoder('utf8');
      const byteLimit = Math.min(stat.size, maxBytes);
      let truncated = stat.size > maxBytes;
      let discardingOversizedLine = false;
      let offset = 0;
      let carry = '';
      let rowCount = 0;

      const consumeLine = (rawLine: string): void => {
        const trimmed = rawLine.trim();
        if (!trimmed || (skipLine && skipLine.test(trimmed))) return;
        try {
          const obj = JSON.parse(trimmed);
          if (obj && typeof obj === 'object') {
            rowCount += 1;
            onRow(obj as Record<string, unknown>);
          }
        } catch {
          // 跳过未写完或损坏的单行日志
        }
      };

      const drainCompleteLines = (): void => {
        let nlIdx = carry.indexOf('\n');
        while (nlIdx !== -1) {
          const line = carry.slice(0, nlIdx);
          carry = carry.slice(nlIdx + 1);
          if (line.length > maxSingleLineChars) {
            truncated = true;
          } else {
            consumeLine(line);
          }
          nlIdx = carry.indexOf('\n');
        }
        // 单行未遇换行但已超过单行字符硬上限时：不解析残缺半行，标记 truncated 并持续丢弃直至该行真正的 '\n' 边界
        if (carry.length > maxSingleLineChars) {
          truncated = true;
          discardingOversizedLine = true;
          carry = '';
        }
      };

      try {
        while (offset < byteLimit) {
          const toRead = Math.min(buf.length, byteLimit - offset);
          const bytesRead = fs.readSync(fd, buf, 0, toRead, offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
          const chunkText = decoder.write(buf.subarray(0, bytesRead));

          if (discardingOversizedLine) {
            const nlIdx = chunkText.indexOf('\n');
            if (nlIdx === -1) {
              continue;
            }
            discardingOversizedLine = false;
            carry = chunkText.slice(nlIdx + 1);
          } else {
            carry += chunkText;
          }

          drainCompleteLines();
        }

        const tailText = decoder.end();
        if (discardingOversizedLine) {
          const nlIdx = tailText.indexOf('\n');
          if (nlIdx !== -1) {
            discardingOversizedLine = false;
            carry = tailText.slice(nlIdx + 1);
            drainCompleteLines();
          }
        } else if (tailText) {
          carry += tailText;
          drainCompleteLines();
        }

        if (!discardingOversizedLine && carry.length > 0) {
          if (stat.size <= maxBytes && carry.length <= maxSingleLineChars) {
            consumeLine(carry);
          } else {
            truncated = true;
          }
        }
      } finally {
        fs.closeSync(fd);
      }

      return { rowCount, truncated };
    } catch {
      return { rowCount: 0, truncated: false };
    }
  }

  private static readOversizedFileSlices(
    filePath: string,
    fileSize: number,
    maxLines: number,
    skipLine?: RegExp
  ): Record<string, unknown>[] {
    const fd = fs.openSync(filePath, 'r');
    try {
      const headBuf = Buffer.allocUnsafe(FileScanHelper.HEAD_SLICE_BYTES);
      const headRead = fs.readSync(fd, headBuf, 0, FileScanHelper.HEAD_SLICE_BYTES, 0);
      const headText = headBuf.subarray(0, headRead).toString('utf8');
      const headLines = headText.split('\n');
      // 丢弃头部切片末尾可能被截断的半行
      headLines.pop();

      const tailOffset = Math.max(FileScanHelper.HEAD_SLICE_BYTES, fileSize - FileScanHelper.TAIL_SLICE_BYTES);
      const tailLength = fileSize - tailOffset;
      const tailBuf = Buffer.allocUnsafe(tailLength);
      const tailRead = fs.readSync(fd, tailBuf, 0, tailLength, tailOffset);
      const tailText = tailBuf.subarray(0, tailRead).toString('utf8');
      const tailLines = tailText.split('\n');
      // 丢弃尾部切片开头可能被截断的半行
      tailLines.shift();

      const combined = [...headLines.slice(0, 300), ...tailLines.slice(-Math.max(1, maxLines - 300))];
      return FileScanHelper.parseLinesArray(combined, skipLine);
    } finally {
      fs.closeSync(fd);
    }
  }

  private static parseLinesArray(lines: string[], skipLine?: RegExp): Record<string, unknown>[] {
    const parsed: Record<string, unknown>[] = [];
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || (skipLine && skipLine.test(trimmed))) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object') {
          parsed.push(obj as Record<string, unknown>);
        }
      } catch {
        // 跳过未写完或损坏的单行日志
      }
    }
    return parsed;
  }

  /**
   * 从完整工作目录路径提取简短可读的项目名
   */
  public static extractProjectName(projectPath: string): string {
    if (!projectPath || projectPath === 'unknown') {
      return '未命名工作区';
    }
    const normalized = projectPath.replace(/\\/g, '/').replace(/\/+$/, '');
    const segments = normalized.split('/').filter(Boolean);
    if (segments.length === 0) {
      return normalized;
    }
    if (segments.length >= 2) {
      return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
    }
    return segments[segments.length - 1];
  }

  /**
   * 将会话首句标题做敏感信息脱敏并裁剪为适合列表展示的长度，防止首句提问中的密钥明文外露
   */
  public static cleanTitle(raw: string | undefined, fallback: string): string {
    if (!raw) {
      return fallback;
    }
    // 先在前 8KB 范围内合并连续空白并去首尾空格，防止前导大量空行在 180 字符脱敏截断时把标题截成 "..."
    const compactHead = raw.slice(0, 8192).replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!compactHead) {
      return fallback;
    }
    const redacted = RiskDetector.redactSecrets(compactHead).replace(/\s+/g, ' ').trim();
    if (!redacted) {
      return fallback;
    }
    return redacted.length > 72 ? `${redacted.slice(0, 72)}...` : redacted;
  }

  /**
   * 判断规范化后的路径是否为系统受管目录、临时目录或隐藏点目录（仅锚定具体系统路径，保留 /var/www、/opt/projects 等部署/开发目录）
   */
  private static isExcludedSystemOrHiddenPath(normalized: string, homeNormalized: string): boolean {
    // 排除任意层级的隐藏目录或隐藏文件（如 .agents / .gemini / .codex / .nvm / .ssh）
    if (/(?:^|\/)\.[^/]+(?:\/|$)/.test(normalized)) {
      return true;
    }
    // Unix / macOS 根目录下的内核、配置与临时目录
    if (/^\/(?:tmp|temp|etc|proc|sys|dev|Library|System)(?:\/|$)/i.test(normalized)) {
      return true;
    }
    // /var 与 /private 仅排除系统临时、日志、缓存、运行时目录，放行 /var/www 等常见工程目录
    if (
      /^\/(?:private\/)?(?:tmp|etc)(?:\/|$)/i.test(normalized) ||
      /^\/(?:private\/)?var\/(?:folders|tmp|log|run|db|cache|spool|vm|backups|mail|lib\/docker|lib\/containerd)(?:\/|$)/i.test(
        normalized
      )
    ) {
      return true;
    }
    // /opt 仅排除常见系统软件包管理器前缀，放行 /opt/<project> 等 Linux 业务代码目录
    if (/^\/opt\/(?:homebrew|local|hostedtoolcache)(?:\/|$)/i.test(normalized)) {
      return true;
    }
    // macOS 用户主目录下的 ~/Library 系统库目录（区分大小写或锚定 /Users/<user>/Library，不误伤业务路径下的 library）
    if (
      (homeNormalized && (normalized === `${homeNormalized}/Library` || normalized.startsWith(`${homeNormalized}/Library/`))) ||
      /^\/Users\/[^/]+\/Library(?:\/|$)/.test(normalized)
    ) {
      return true;
    }
    // Windows 系统目录、盘符级临时目录与用户 AppData 目录
    if (
      /^[a-zA-Z]:\/(?:Windows|Temp|tmp|Program Files|Program Files \(x86\)|ProgramData)(?:\/|$)/i.test(normalized) ||
      /^[a-zA-Z]:\/Users\/[^/]+\/AppData(?:\/|$)/i.test(normalized) ||
      (homeNormalized && normalized.toLowerCase().startsWith(`${homeNormalized.toLowerCase()}/appdata/`))
    ) {
      return true;
    }
    return false;
  }

  /**
   * 判断路径是否退到了磁盘根目录、挂载顶层目录或用户主目录本身，防止把家目录或 /var/www 顶层当成具体工程项目
   */
  private static isRootOrHomePath(posixPath: string, homeNormalized: string): boolean {
    if (!posixPath || posixPath === '/' || /^[a-zA-Z]:$/.test(posixPath)) {
      return true;
    }
    if (posixPath === homeNormalized || posixPath === path.posix.dirname(homeNormalized)) {
      return true;
    }
    if (/^\/(?:Users|home)(?:\/[^/]+)?$/.test(posixPath) || /^\/(?:var|var\/www|opt|srv)$/i.test(posixPath)) {
      return true;
    }
    if (/^[a-zA-Z]:\/Users(?:\/[^/]+)?$/i.test(posixPath)) {
      return true;
    }
    return false;
  }

  /**
   * 从工具调用涉及的绝对路径反推所属项目根目录（同时兼容 Unix `/...` 与 Windows `C:\...` 路径，并排除隐藏/系统临时目录）
   */
  public static inferWorkspaceFromPath(candidatePath: string): string | null {
    const isUnixAbs = Boolean(candidatePath && candidatePath.startsWith('/'));
    const isWinAbs = Boolean(candidatePath && /^[a-zA-Z]:[\\/]/.test(candidatePath));
    if (!isUnixAbs && !isWinAbs) {
      return null;
    }

    const normalized = candidatePath.replace(/\\/g, '/').replace(/\/+$/, '');
    const homeNormalized = os.homedir().replace(/\\/g, '/').replace(/\/+$/, '');
    if (FileScanHelper.isExcludedSystemOrHiddenPath(normalized, homeNormalized)) {
      return null;
    }

    let current = normalized;
    try {
      if (isUnixAbs && fs.existsSync(current) && fs.statSync(current).isFile()) {
        current = path.posix.dirname(current);
      } else if (path.posix.extname(current)) {
        current = path.posix.dirname(current);
      }
    } catch {
      if (path.posix.extname(current)) {
        current = path.posix.dirname(current);
      }
    }

    if (FileScanHelper.isRootOrHomePath(current, homeNormalized)) {
      return null;
    }

    // 向上回溯最多 6 层寻找常见项目工程标志文件（.git / package.json / pom.xml 等）
    const markers = ['.git', 'package.json', 'pom.xml', 'go.mod', 'Cargo.toml', 'pyproject.toml'];
    let probe = current;
    for (let depth = 0; depth < 6; depth++) {
      if (FileScanHelper.isRootOrHomePath(probe, homeNormalized)) {
        break;
      }
      try {
        for (const marker of markers) {
          if (fs.existsSync(path.join(probe, marker))) {
            return probe;
          }
        }
      } catch {
        break;
      }
      const parent = path.posix.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }

    // 磁盘上已不存在的历史目录（或跨系统路径）：仅当停留在明确的源码/构建/测试子目录时再向上退一层，保留 app 等常见工程名
    if (/\/(?:src|lib|dist|build|test|tests|__tests__)$/i.test(current)) {
      const parent = path.posix.dirname(current);
      if (!FileScanHelper.isRootOrHomePath(parent, homeNormalized)) {
        return parent;
      }
    }

    return current;
  }

  /**
   * 将时间转换为本机时区的 YYYY-MM-DD 日期键（不用 toISOString，避免按 UTC 错分天）
   */
  public static toLocalDateKey(input: string | number | Date): string {
    if (input === '' || input === undefined || input === null) {
      return '';
    }
    const d = new Date(input);
    if (Number.isNaN(d.getTime())) {
      return '';
    }
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${month}-${day}`;
  }

  /**
   * 统一将秒级/毫秒级数字或日期字符串归一化为毫秒时间戳（无效值返回 0）
   */
  public static normalizeEpochMs(val: unknown): number {
    if (typeof val === 'string' && val.trim()) {
      const parsedDate = Date.parse(val);
      if (!Number.isNaN(parsedDate) && parsedDate > 0) return parsedDate;
      const num = Number(val);
      if (Number.isFinite(num) && num > 0) {
        return num < 10_000_000_000 ? num * 1000 : num;
      }
      return 0;
    }
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      return val < 10_000_000_000 ? val * 1000 : val;
    }
    return 0;
  }

  /**
   * 统一将任意时间字段转为 ISO 字符串（无效值返回空串）
   */
  public static normalizeIsoTimestamp(val: unknown): string {
    const ms = FileScanHelper.normalizeEpochMs(val);
    return ms > 0 ? new Date(ms).toISOString() : '';
  }

  /**
   * 统一按本地自然日累加会话每日 Token、花费与缓存省钱明细桶
   */
  public static appendDailyBucket(
    bucketMap: Map<string, SessionDailyBucket>,
    dateOrIso: string | number | Date,
    tokens: number,
    costUsd: number,
    savedUsd: number
  ): void {
    if (tokens <= 0) return;
    const dayKey =
      typeof dateOrIso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(dateOrIso)
        ? dateOrIso
        : FileScanHelper.toLocalDateKey(dateOrIso);
    if (!dayKey) return;
    const existing = bucketMap.get(dayKey);
    if (existing) {
      existing.tokens += tokens;
      existing.costUsd = Number((existing.costUsd + costUsd).toFixed(8));
      existing.savedUsd = Number((existing.savedUsd + savedUsd).toFixed(8));
    } else {
      bucketMap.set(dayKey, {
        date: dayKey,
        tokens,
        costUsd: Number(costUsd.toFixed(8)),
        savedUsd: Number(savedUsd.toFixed(8)),
      });
    }
  }

  /**
   * 受体积上限保护地读取 JSON 文件（默认最大 16MB），避免超大嵌入图片 JSON 撑爆内存
   */
  public static readBoundedJsonFile<T = unknown>(
    filePath: string,
    maxBytes = FileScanHelper.DIRECT_READ_LIMIT_BYTES
  ): T | null {
    try {
      const stat = fs.statSync(filePath, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.size === 0 || stat.size > maxBytes) {
        return null;
      }
      return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
    } catch {
      return null;
    }
  }

  /** 由扫描层区分“没有会话”和“会话过大”，避免读取保护导致账单静默消失。 */
  public static exceedsJsonReadLimit(size: number): boolean {
    return size > FileScanHelper.DIRECT_READ_LIMIT_BYTES;
  }

  /**
   * 受体积上限保护地读取文本文件（超出上限时仅截取头部 + 尾部片段）
   */
  public static readBoundedTextFile(
    filePath: string,
    maxBytes = FileScanHelper.DIRECT_READ_LIMIT_BYTES
  ): string {
    try {
      const stat = fs.statSync(filePath, { throwIfNoEntry: false });
      if (!stat || !stat.isFile() || stat.size === 0) return '';
      if (stat.size <= maxBytes) {
        return fs.readFileSync(filePath, 'utf8');
      }
      const fd = fs.openSync(filePath, 'r');
      try {
        const half = Math.floor(maxBytes / 2);
        const head = Buffer.allocUnsafe(half);
        const tail = Buffer.allocUnsafe(half);
        const hr = fs.readSync(fd, head, 0, half, 0);
        const tr = fs.readSync(fd, tail, 0, half, stat.size - half);
        return `${head.subarray(0, hr).toString('utf8')}\n${tail.subarray(0, tr).toString('utf8')}`;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return '';
    }
  }
}
