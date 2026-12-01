import fs from 'node:fs';
import { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';

export interface SecurityCheckResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
}

/**
 * 本地守护安全与运行态工具类：提供防跨站请求伪造 (CSRF)、防 DNS 重绑定、请求体限流与运行端口共享能力
 */
export class RuntimeSecurityHelper {
  private static readonly ALLOWED_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
  private static readonly ALLOWED_ORIGIN_RE = /^(?:http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?|file:\/\/)$/i;

  /**
   * 校验本地 HTTP 请求的 Host、Origin、Sec-Fetch-Site 与 Content-Type，防止外部恶意网页跨站篡改防火墙配置
   */
  public static validateRequest(req: IncomingMessage): SecurityCheckResult {
    const host = (req.headers.host || '').trim();
    if (!host || !RuntimeSecurityHelper.ALLOWED_HOST_RE.test(host)) {
      return { ok: false, statusCode: 403, error: 'Forbidden or missing Host header' };
    }

    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite === 'cross-site') {
      return { ok: false, statusCode: 403, error: 'Cross-site request blocked by Agent Warden' };
    }

    const origin = req.headers.origin;
    if (origin && !RuntimeSecurityHelper.ALLOWED_ORIGIN_RE.test(origin)) {
      return { ok: false, statusCode: 403, error: 'Cross-origin request blocked by Agent Warden' };
    }

    if (req.method === 'POST') {
      const contentType = (req.headers['content-type'] || '').toLowerCase();
      if (!contentType.startsWith('application/json')) {
        return {
          ok: false,
          statusCode: 415,
          error: 'Content-Type must be application/json',
        };
      }
    }

    return { ok: true };
  }

  /**
   * 带字节上限保护的 JSON 请求体读取器（默认上限 1MB，防止异常大包耗尽本地内存）
   */
  public static readBoundedJsonBody<T>(
    req: IncomingMessage,
    maxBytes = 1_048_576
  ): Promise<{ ok: boolean; statusCode?: number; data: T }> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const finish = (result: { ok: boolean; statusCode?: number; data: T }) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      req.on('data', (chunk: Buffer) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          req.resume();
          finish({ ok: false, statusCode: 413, data: {} as T });
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (settled) return;
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          finish({ ok: true, data: (text ? JSON.parse(text) : {}) as T });
        } catch {
          finish({ ok: false, statusCode: 400, data: {} as T });
        }
      });

      req.on('aborted', () => {
        finish({ ok: false, statusCode: 400, data: {} as T });
      });

      req.on('close', () => {
        if (!req.complete) {
          finish({ ok: false, statusCode: 400, data: {} as T });
        }
      });

      req.on('error', () => {
        finish({ ok: false, statusCode: 400, data: {} as T });
      });
    });
  }

  /**
   * 将守护进程当前监听端口以 0600 仅本人读写权限记录到 ~/.agent-warden/runtime.json，供命令行 hook 自动寻址
   */
  public static writeRuntimePort(port: number, configDir = path.join(os.homedir(), '.agent-warden')): void {
    try {
      fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
      const runtimePath = path.join(configDir, 'runtime.json');
      const payload = JSON.stringify({ port, pid: process.pid, updatedAt: new Date().toISOString() }, null, 2);
      fs.writeFileSync(runtimePath, payload, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // 忽略只读文件系统异常
    }
  }

  /**
   * 读取当前活跃守护进程端口；记录的进程已退出或文件缺失时回退默认端口 4789
   */
  public static readRuntimePort(
    fallbackPort = 4789,
    configDir = path.join(os.homedir(), '.agent-warden')
  ): number {
    try {
      const runtimePath = path.join(configDir, 'runtime.json');
      if (!fs.existsSync(runtimePath)) {
        return fallbackPort;
      }
      const raw = JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as { port?: unknown; pid?: unknown };
      const parsedPort = Number(raw.port);
      if (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535) {
        return fallbackPort;
      }
      if (!RuntimeSecurityHelper.isProcessAlive(Number(raw.pid))) {
        return fallbackPort;
      }
      return parsedPort;
    } catch {
      return fallbackPort;
    }
  }

  /**
   * 服务退出时清理运行态文件（仅当文件记录的是当前进程时才删除，避免误删其他实例的记录）
   */
  public static clearRuntimePort(configDir = path.join(os.homedir(), '.agent-warden')): void {
    try {
      const runtimePath = path.join(configDir, 'runtime.json');
      if (!fs.existsSync(runtimePath)) {
        return;
      }
      const raw = JSON.parse(fs.readFileSync(runtimePath, 'utf8')) as { pid?: unknown };
      if (Number(raw.pid) === process.pid) {
        fs.unlinkSync(runtimePath);
      }
    } catch {
      // 忽略清理失败
    }
  }

  /**
   * 判断指定进程是否仍在运行（signal 0 只做存在性检查，不会真正发送信号）
   */
  private static isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
      return false;
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM 表示进程存在但属于其他用户
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  }
}
