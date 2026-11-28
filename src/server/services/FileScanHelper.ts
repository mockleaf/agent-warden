import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RiskDetector } from './RiskDetector.js';

export interface JsonLinesReadResult {
  rows: Record<string, unknown>[];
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
    const redacted = RiskDetector.redactSecrets(raw);
    const singleLine = redacted.replace(/\s+/g, ' ').trim();
    if (!singleLine) {
      return fallback;
    }
    return singleLine.length > 72 ? `${singleLine.slice(0, 72)}...` : singleLine;
  }

  /**
   * 从工具调用涉及的绝对路径反推所属项目根目录（排除隐藏配置目录与系统临时目录）
   */
  public static inferWorkspaceFromPath(candidatePath: string): string | null {
    if (!candidatePath || !candidatePath.startsWith('/')) {
      return null;
    }
    // 排除所有以点号开头的隐藏目录（如 .nvm / .gemini / .agents / .codex / .ssh）及系统临时/库目录
    if (/(?:^|\/)\.[^\/]+(?:\/|$)|\/(tmp|var|private|Library|opt)\//.test(`${candidatePath}/`)) {
      return null;
    }

    const home = os.homedir();
    let current = candidatePath.replace(/\/+$/, '');
    try {
      if (fs.existsSync(current) && fs.statSync(current).isFile()) {
        current = path.dirname(current);
      } else if (path.extname(current)) {
        current = path.dirname(current);
      }
    } catch {
      if (path.extname(current)) {
        current = path.dirname(current);
      }
    }

    if (!current || current === '/' || current === home) {
      return null;
    }

    // 向上回溯最多 6 层寻找常见项目工程标志文件（.git / package.json / pom.xml 等）
    const markers = ['.git', 'package.json', 'pom.xml', 'go.mod', 'Cargo.toml', 'pyproject.toml'];
    let probe = current;
    for (let depth = 0; depth < 6; depth++) {
      if (!probe || probe === '/' || probe === home || probe === path.dirname(home)) {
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
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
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
}
