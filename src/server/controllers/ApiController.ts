import { IncomingMessage, ServerResponse } from 'node:http';
import { isHookSupportedProvider } from '../../shared/agentCatalog.js';
import { FirewallPolicy, HookEvaluateRequest } from '../../shared/types.js';
import { FirewallService } from '../services/FirewallService.js';
import { RuntimeSecurityHelper } from '../services/RuntimeSecurityHelper.js';
import { SessionScannerService } from '../services/SessionScannerService.js';

/**
 * 轻量 HTTP 接口控制层：只负责请求安全准入、参数接收与响应输出，所有业务逻辑均委托给 Service 层
 */
export class ApiController {
  private static readonly MAX_SSE_CLIENTS = 32;
  private readonly scannerService: SessionScannerService;
  private readonly firewallService: FirewallService;
  private readonly projectRoot: string;
  private readonly sseClients = new Set<ServerResponse>();

  constructor(scannerService: SessionScannerService, firewallService: FirewallService, projectRoot: string) {
    this.scannerService = scannerService;
    this.firewallService = firewallService;
    this.projectRoot = projectRoot;

    this.firewallService.subscribe(() => this.broadcastEvent('firewall_updated'));
    // 桌面应用进程在后台驻留菜单栏时始终视为有人值守（拦截时自动唤起窗口）；纯命令行服务则看是否有网页连接
    const isDesktopApp = Boolean(process.versions && process.versions.electron);
    this.firewallService.setApproverProbe(() => isDesktopApp || this.sseClients.size > 0);
  }

  /**
   * 统一分发 /api/* 路由请求（前置防跨站与请求体大小校验）
   */
  public async handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const secCheck = RuntimeSecurityHelper.validateRequest(req);
    if (!secCheck.ok) {
      this.sendJson(res, secCheck.statusCode || 403, { error: secCheck.error });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/snapshot') {
      const forceFresh = Boolean(req.url && /[?&]fresh=1\b/.test(req.url));
      const snapshot = this.scannerService.getCoalescedSnapshot(
        this.firewallService.getPolicy(),
        this.firewallService.getInterceptEvents(),
        this.firewallService.buildHookSnippets(this.projectRoot),
        forceFresh
      );
      this.sendJson(res, 200, snapshot);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      this.attachSseClient(req, res);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/policy') {
      const parsed = await RuntimeSecurityHelper.readBoundedJsonBody<Partial<FirewallPolicy>>(req);
      if (!parsed.ok) {
        this.sendJson(res, parsed.statusCode || 400, { error: 'Invalid request body' });
        return;
      }
      const updated = this.firewallService.updatePolicy(parsed.data);
      this.sendJson(res, 200, updated);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/guard/evaluate') {
      // 在读取包体前即挂载断连监听，防止调用端在微任务间隙按 Ctrl+C 断开导致弹窗空挂
      const disconnectAbort = new AbortController();
      const onDisconnect = () => {
        if (!res.writableEnded) {
          disconnectAbort.abort();
        }
      };
      req.once('aborted', onDisconnect);
      res.once('close', onDisconnect);

      // 钩子评估接口放宽至 32MB 包体上限，配合 HookRunner 摘要瘦身彻底杜绝大文件/长命令因 413 超限被漏放
      const parsed = await RuntimeSecurityHelper.readBoundedJsonBody<HookEvaluateRequest>(req, 32 * 1024 * 1024);
      if (!parsed.ok) {
        if (!res.writableEnded && !res.destroyed) {
          this.sendJson(res, parsed.statusCode || 400, { error: 'Invalid or oversized request body' });
        }
        return;
      }
      if (req.aborted || res.destroyed || res.socket?.destroyed) {
        disconnectAbort.abort();
      }
      const result = await this.firewallService.evaluateToolCall(parsed.data, 15_000, disconnectAbort.signal);
      if (!disconnectAbort.signal.aborted && !res.writableEnded && !res.destroyed) {
        this.sendJson(res, 200, result);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/guard/resolve') {
      const parsed = await RuntimeSecurityHelper.readBoundedJsonBody<Record<string, unknown>>(req);
      if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') {
        this.sendJson(res, parsed.statusCode || 400, { error: 'Invalid request body' });
        return;
      }
      const eventId = typeof parsed.data.eventId === 'string' ? parsed.data.eventId : '';
      const action = parsed.data.action === 'approve' || parsed.data.action === 'block' ? parsed.data.action : null;
      if (!eventId || !action) {
        this.sendJson(res, 400, { error: 'eventId and valid action (approve|block) are required' });
        return;
      }
      const resolved = this.firewallService.resolvePendingEvent(eventId, action);
      if (!resolved.event) {
        this.sendJson(res, 404, { error: 'Event not found' });
      } else if (!resolved.ok) {
        // 事件已超时或已被处理，返回当前真实状态
        this.sendJson(res, 409, { error: 'Event already resolved', event: resolved.event });
      } else {
        this.sendJson(res, 200, resolved.event);
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/api/hooks/manage') {
      const parsed = await RuntimeSecurityHelper.readBoundedJsonBody<Record<string, unknown>>(req);
      if (!parsed.ok || !parsed.data || typeof parsed.data !== 'object') {
        this.sendJson(res, parsed.statusCode || 400, { error: 'Invalid request body' });
        return;
      }
      const target = isHookSupportedProvider(parsed.data.target) ? parsed.data.target : null;
      const action = parsed.data.action === 'install' || parsed.data.action === 'uninstall' ? parsed.data.action : null;
      if (!target || !action) {
        this.sendJson(res, 400, { error: 'valid hook target and action (install|uninstall) are required' });
        return;
      }
      const result = this.firewallService.manageClientHook(this.projectRoot, target, action);
      this.sendJson(res, result.ok ? 200 : 422, result);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/guard/simulate') {
      const parsed = await RuntimeSecurityHelper.readBoundedJsonBody<Record<string, unknown>>(req);
      if (!parsed.ok) {
        this.sendJson(res, parsed.statusCode || 400, { error: 'Invalid request body' });
        return;
      }
      const rawScenario = parsed.data && typeof parsed.data === 'object' ? parsed.data.scenario : undefined;
      const scenario =
        rawScenario === 'loop' || rawScenario === 'secret' || rawScenario === 'command' ? rawScenario : 'secret';
      void this.firewallService.triggerSimulation(scenario);
      this.sendJson(res, 202, { started: true });
      return;
    }

    this.sendJson(res, 404, { error: 'API endpoint not found' });
  }

  /**
   * 主动结束所有活跃的 SSE 推送流，确保服务退出时不因长连接挂起
   */
  public closeAllStreams(): void {
    for (const client of this.sseClients) {
      client.end();
    }
    this.sseClients.clear();
  }

  private attachSseClient(req: IncomingMessage, res: ServerResponse): void {
    // 超过连接上限时淘汰最早的闲置连接，避免句柄耗尽
    if (this.sseClients.size >= ApiController.MAX_SSE_CLIENTS) {
      const oldest = this.sseClients.values().next().value;
      if (oldest) {
        oldest.end();
        this.sseClients.delete(oldest);
      }
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write('data: {"type":"connected"}\n\n');
    this.sseClients.add(res);
    const cleanup = () => this.sseClients.delete(res);
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  private broadcastEvent(type: string): void {
    const payload = `data: ${JSON.stringify({ type, ts: Date.now() })}\n\n`;
    for (const client of this.sseClients) {
      if (client.destroyed || client.writableEnded) {
        this.sseClients.delete(client);
        continue;
      }
      client.write(payload);
    }
  }

  private sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }
}
