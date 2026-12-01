import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ApiController } from './controllers/ApiController.js';
import { FirewallService } from './services/FirewallService.js';
import { RuntimeSecurityHelper } from './services/RuntimeSecurityHelper.js';
import { SessionScannerService } from './services/SessionScannerService.js';

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

// 严格本机内容安全策略：禁止前端页面加载任何外网脚本、外联请求或被嵌入外部 iframe
const STATIC_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

/**
 * 本地守护服务宿主类：仅监听 127.0.0.1 回环网卡，同时承载 API 与构建后的前端静态界面
 */
export class WardenServer {
  private readonly server: http.Server;
  private readonly uiDistDir: string;
  private readonly projectRoot: string;
  private readonly firewallService: FirewallService;
  private readonly apiController: ApiController;
  // 是否由本实例写入了 runtime.json（退出时据此清理）
  private recordedRuntime = false;

  constructor(
    projectRoot: string,
    scannerService = new SessionScannerService(),
    firewallService = new FirewallService()
  ) {
    this.projectRoot = projectRoot;
    this.firewallService = firewallService;
    this.uiDistDir = path.resolve(projectRoot, 'dist-ui');
    this.apiController = new ApiController(scannerService, firewallService, projectRoot);

    this.server = http.createServer(async (req, res) => {
      try {
        const secCheck = RuntimeSecurityHelper.validateRequest(req);
        if (!secCheck.ok && !(req.url || '/').startsWith('/api/')) {
          res.writeHead(secCheck.statusCode || 403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(secCheck.error || 'Forbidden');
          return;
        }

        const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = urlObj.pathname;

        if (pathname.startsWith('/api/')) {
          await this.apiController.handle(req, res, pathname);
          return;
        }

        this.serveStaticUi(pathname, res, req.method || 'GET');
      } catch {
        // 顶层异常兜底保护：任何畸形请求或内部异常均不得击穿守护进程导致防护静默下线
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Internal server error' }));
        } else {
          res.end();
        }
      }
    });
  }

  /**
   * 启动本地 HTTP 服务并返回实际监听端口（支持端口占用时自动回退空闲端口并持久化共享）
   */
  public async start(port = 4789, allowPortFallback = false, recordRuntime = false): Promise<number> {
    this.recordedRuntime = recordRuntime;
    try {
      const boundPort = await this.listenOnce(port);
      if (recordRuntime) {
        RuntimeSecurityHelper.writeRuntimePort(boundPort);
        this.firewallService.autoRepairClientHooks(this.projectRoot);
      }
      return boundPort;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (allowPortFallback && port !== 0 && code === 'EADDRINUSE') {
        const fallbackPort = await this.listenOnce(0);
        if (recordRuntime) {
          RuntimeSecurityHelper.writeRuntimePort(fallbackPort);
          this.firewallService.autoRepairClientHooks(this.projectRoot);
        }
        return fallbackPort;
      }
      throw err;
    }
  }

  private listenOnce(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.removeListener('error', onError);
        const addr = this.server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve(actualPort);
      };

      this.server.once('error', onError);
      this.server.once('listening', onListening);
      this.server.listen(port, '127.0.0.1');
    });
  }

  /**
   * 优雅关闭本地服务（主动断开 SSE 与 Keep-Alive 连接，杜绝退出挂死）
   */
  public stop(): Promise<void> {
    if (this.recordedRuntime) {
      RuntimeSecurityHelper.clearRuntimePort();
      this.recordedRuntime = false;
    }
    this.apiController.closeAllStreams();
    if (!this.server.listening) {
      return Promise.resolve();
    }
    this.server.closeAllConnections();
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }

  public serveStaticUi(pathname: string, res: http.ServerResponse, method = 'GET'): void {
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, {
        Allow: 'GET, HEAD',
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end('Method Not Allowed');
      return;
    }

    let decodedPath = pathname;
    try {
      decodedPath = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400, { 'X-Content-Type-Options': 'nosniff' });
      res.end('Bad Request');
      return;
    }

    const relativePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const safeTarget = path.resolve(this.uiDistDir, relativePath);

    // 严格追加 path.sep 分隔符校验，杜绝同前缀兄弟目录绕过（如 dist-ui-secret）
    if (safeTarget !== this.uiDistDir && !safeTarget.startsWith(this.uiDistDir + path.sep)) {
      res.writeHead(403, { 'X-Content-Type-Options': 'nosniff' });
      res.end('Forbidden');
      return;
    }

    const fileToRead =
      fs.existsSync(safeTarget) && fs.statSync(safeTarget).isFile()
        ? safeTarget
        : path.join(this.uiDistDir, 'index.html');

    if (!fs.existsSync(fileToRead)) {
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': STATIC_CSP,
      });
      res.end(method === 'HEAD' ? undefined : 'Agent Warden API is running. Run `pnpm run build:ui` or open Vite dev server.');
      return;
    }

    const ext = path.extname(fileToRead);
    res.writeHead(200, {
      'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': STATIC_CSP,
    });
    if (method === 'HEAD') {
      res.end();
      return;
    }

    const stream = fs.createReadStream(fileToRead);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Read Error');
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  }
}
