import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getAgentCatalogItem } from '../../shared/agentCatalog.js';
import { AgentProvider, SessionDailyBucket, SessionSummary } from '../../shared/types.js';
import { FileScanHelper } from './FileScanHelper.js';
import { AgentPaths } from './AgentPaths.js';
import { PricingCalculator } from './PricingCalculator.js';
import { SessionRiskTracker } from './SessionRiskTracker.js';

/**
 * Orca 多生态 AI 编程工具统一文件日志解析器：
 * 覆盖 Cursor、Copilot、Cline/Kilo/Roo、OMP、Pi、Prime Agent、OpenClaw、Droid、Grok、Devin、
 * Kimi、Trae、DSH、Kiro、Rovo、Muse、Jcode、Goose、Amp、Continue、Aider 及本机安装探测
 */
export class MultiAgentLogParser {
  private readonly homeDir: string;

  constructor(homeDir = os.homedir()) {
    this.homeDir = homeDir;
  }

  /**
   * 检测某款 AI 工具是否已在本机留有配置或会话目录（用于厂商开关面板标注“本机已安装”）
   */
  public isProviderDetectedOnDisk(provider: AgentProvider): boolean {
    for (const dir of this.getProbePaths(provider)) {
      try {
        if (fs.existsSync(dir)) return true;
      } catch {
        // 忽略无权限目录
      }
    }
    return false;
  }

  /**
   * 列出指定工具的本地会话文件列表（已排除专门走 Codex/Claude/Antigravity/SQLite 的工具）
   */
  public listSessionFiles(provider: AgentProvider): string[] {
    const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(this.homeDir, '.local', 'share');
    const appSupportRoots = this.getIdeGlobalStorageRoots();

    switch (provider) {
      case 'cursor':
        return FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.cursor', 'projects'), '.jsonl').filter(
          (f) => /[\\/]agent-transcripts[\\/]/.test(f)
        );
      case 'copilot': {
        const copilotHome = process.env.COPILOT_HOME?.trim() || path.join(this.homeDir, '.copilot');
        return FileScanHelper.collectFilesBySuffix(path.join(copilotHome, 'session-state'), '.jsonl');
      }
      case 'cline': {
        const dirs = [
          process.env.CLINE_SESSION_DATA_DIR?.trim() || path.join(this.homeDir, '.cline', 'data', 'sessions'),
          ...appSupportRoots.flatMap((g) => [
            path.join(g, 'saoudrizwan.claude-dev', 'tasks'),
            path.join(g, 'kilocode.kilo-code', 'tasks'),
            path.join(g, 'rooveterinaryinc.roo-cline', 'tasks'),
          ]),
        ];
        return MultiAgentLogParser.collectMatchingFiles(
          dirs,
          '.json',
          (f) => path.basename(f) === 'ui_messages.json',
          4
        );
      }
      case 'omp':
        return FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.omp', 'agent', 'sessions'), '.jsonl');
      case 'pi': {
        const piRoot = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(this.homeDir, '.pi', 'agent', 'sessions');
        return FileScanHelper.collectFilesBySuffix(piRoot, '.jsonl');
      }
      case 'prime-agent':
        return FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.prime', 'agent', 'sessions'), '.jsonl');
      case 'openclaw':
        return FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.openclaw', 'agents'), '.jsonl');
      case 'droid':
        return [
          ...FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.factory', 'sessions'), '.jsonl'),
          ...FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.factory', 'projects'), '.jsonl'),
        ];
      case 'grok':
        return MultiAgentLogParser.collectMatchingFiles(
          [path.join(this.homeDir, '.grok', 'sessions')],
          '.json',
          (f) => path.basename(f) === 'summary.json' || f.endsWith('.json'),
          4
        );
      case 'devin': {
        const isDefaultHome = this.homeDir === os.homedir();
        const winAppData = isDefaultHome ? process.env.APPDATA?.trim() : undefined;
        const devinBase =
          (isDefaultHome ? process.env.DEVIN_HOME?.trim() : undefined) ||
          (process.platform === 'win32'
            ? path.join(winAppData || path.join(this.homeDir, 'AppData', 'Roaming'), 'devin', 'cli')
            : path.join(xdgData, 'devin', 'cli'));
        return [
          ...FileScanHelper.collectFilesBySuffix(path.join(devinBase, 'transcripts'), '.json', 3),
          ...FileScanHelper.collectFilesBySuffix(path.join(devinBase, 'agent_logs'), '.json', 3),
        ];
      }
      case 'kimi':
        return [
          ...MultiAgentLogParser.collectMatchingFiles(
            [path.join(this.homeDir, '.kimi-code', 'sessions')],
            '.json',
            (f) => path.basename(f) === 'state.json',
            4
          ),
          ...FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.kimi', 'sessions'), '.jsonl', 4),
        ];
      case 'trae':
        return FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.trae'), '.jsonl', 5);
      case 'dsh':
        return FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.dsh', 'sessions'), '.jsonl', 4);
      case 'kiro':
        return FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.kiro', 'sessions', 'cli'), '.json', 3);
      case 'rovo':
        return MultiAgentLogParser.collectMatchingFiles(
          [path.join(this.homeDir, '.rovodev', 'sessions')],
          '.json',
          (f) => path.basename(f) === 'metadata.json',
          4
        );
      case 'muse':
        return MultiAgentLogParser.collectMatchingFiles(
          [path.join(xdgData, 'muse', 'sessions')],
          '.jsonl',
          (f) => path.basename(f) === 'session.jsonl',
          4
        );
      case 'jcode':
        return MultiAgentLogParser.collectMatchingFiles(
          [path.join(process.env.JCODE_HOME?.trim() || path.join(this.homeDir, '.jcode'), 'sessions')],
          '.json',
          (f) => path.basename(f).startsWith('session_'),
          3
        );
      case 'goose':
        return FileScanHelper.collectFilesBySuffix(path.join(xdgData, 'goose', 'sessions'), '.jsonl', 4);
      case 'amp':
        return FileScanHelper.collectFilesBySuffix(path.join(xdgData, 'amp', 'threads'), '.json', 4);
      case 'continue':
        return FileScanHelper.collectFilesBySuffix(path.join(this.homeDir, '.continue', 'sessions'), '.json', 3).filter(
          (f) => path.basename(f) !== 'sessions.json'
        );
      case 'aider': {
        const histFile = path.join(this.homeDir, '.aider.chat.history.md');
        return fs.existsSync(histFile) ? [histFile] : [];
      }
      default:
        return [];
    }
  }

  /**
   * 解析单个会话文件，自动适配 JSONL 事件流、Cline 任务消息数组、JSON 会话快照与 Aider 历史格式
   */
  public parseSessionFile(provider: AgentProvider, filePath: string, loopThreshold: number): SessionSummary | null {
    if (provider === 'aider' && filePath.endsWith('.md')) {
      return this.parseAiderHistory(filePath);
    }
    if (provider === 'cline' && path.basename(filePath) === 'ui_messages.json') {
      return this.parseClineUiMessages(filePath, loopThreshold);
    }
    if (filePath.endsWith('.jsonl')) {
      return this.parseGenericJsonlSession(provider, filePath, loopThreshold);
    }
    if (filePath.endsWith('.json')) {
      return this.parseGenericJsonSession(provider, filePath, loopThreshold);
    }
    return null;
  }

  /**
   * 解析通用 JSONL 会话（兼容 OMP / Pi / Prime / OpenClaw MessageGraph、Cursor、Copilot、Droid、Muse、Goose、Kimi 等）
   */
  private parseGenericJsonlSession(
    provider: AgentProvider,
    filePath: string,
    loopThreshold: number
  ): SessionSummary | null {
    let sessionId = path.basename(filePath, '.jsonl');
    let projectPath = MultiAgentLogParser.inferProjectPathFromFilePath(provider, filePath);
    let model = MultiAgentLogParser.defaultModelForProvider(provider);
    let startedAt = '';
    let updatedAt = '';
    let explicitTitle = '';
    let firstPrompt = '';
    let turnCount = 0;
    let uncachedInput = 0;
    let cachedInput = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let peakContextTokens = 0;
    let totalCostUsd = 0;
    let totalSavedUsd = 0;
    let userCharCount = 0;
    let assistantCharCount = 0;

    const bucketMap = new Map<string, SessionDailyBucket>();
    const riskTracker = new SessionRiskTracker(sessionId, provider, loopThreshold);
    let droidSidecarTokens: { uncached: number; cached: number; out: number } | null = null;

    // Droid 会话在同级 .settings.json 保存汇总 Token 用量（仅当 .jsonl 行内未落盘单步 usage 时作兜底，杜绝汇总+明细双算）
    if (provider === 'droid') {
      const sidecar = filePath.replace(/\.jsonl$/i, '.settings.json');
      const meta = FileScanHelper.readBoundedJsonFile<Record<string, unknown>>(sidecar, 2 * 1024 * 1024);
      if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
        if (typeof meta.model === 'string' && meta.model) model = meta.model;
        if (typeof meta.cwd === 'string' && meta.cwd) projectPath = meta.cwd;
        if (typeof meta.title === 'string' && meta.title) explicitTitle = meta.title;
        const tu = meta.tokenUsage as Record<string, unknown> | undefined;
        if (tu && typeof tu === 'object') {
          const sIn = Math.max(0, Number(tu.inputTokens ?? tu.input_tokens ?? 0));
          const sCreate = Math.max(0, Number(tu.cacheCreationTokens ?? tu.cache_creation_input_tokens ?? 0));
          const sRead = Math.max(0, Number(tu.cacheReadTokens ?? tu.cache_read_input_tokens ?? 0));
          const sOut = Math.max(0, Number(tu.outputTokens ?? tu.output_tokens ?? 0));
          if (sIn + sCreate + sRead + sOut > 0) {
            droidSidecarTokens = { uncached: sIn + sCreate, cached: sRead, out: sOut };
          }
        }
      }
    }

    const scanRes = FileScanHelper.forEachJsonLine(filePath, (row) => {
      const ts = MultiAgentLogParser.extractIsoTimestamp(row);
      if (ts) {
        if (!startedAt) startedAt = ts;
        updatedAt = ts;
      }

      const rowType = typeof row.type === 'string' ? row.type : '';
      const dataObj = row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : null;

      // 识别会话元数据事件（MessageGraph session / Copilot session.start / session_info）
      if (rowType === 'session' || rowType === 'session.start' || rowType === 'session_info') {
        const sid = (row.id ?? dataObj?.sessionId ?? row.sessionId) as unknown;
        if (typeof sid === 'string' && sid) sessionId = sid;
        const ctx = dataObj?.context && typeof dataObj.context === 'object' ? (dataObj.context as Record<string, unknown>) : null;
        const cwd = row.cwd ?? dataObj?.cwd ?? ctx?.cwd ?? ctx?.gitRoot;
        if (typeof cwd === 'string' && cwd) projectPath = cwd;
        const nm = row.name ?? row.title ?? dataObj?.title;
        if (typeof nm === 'string' && nm.trim()) explicitTitle = nm.trim();
      }

      if (rowType === 'model_change' || rowType === 'session.model_change') {
        const nextModel = row.modelId ?? row.model ?? dataObj?.newModel ?? dataObj?.model;
        if (typeof nextModel === 'string' && nextModel) model = nextModel;
      }

      if (typeof row.cwd === 'string' && row.cwd) projectPath = row.cwd;
      if (typeof row.sessionId === 'string' && row.sessionId) sessionId = row.sessionId;

      // 提取消息体（兼容 { message: { role, content, usage } }、{ role, content }、Copilot { type: 'user.message', data }）
      const msgObj =
        row.message && typeof row.message === 'object' && !Array.isArray(row.message)
          ? (row.message as Record<string, unknown>)
          : null;
      const role =
        (typeof msgObj?.role === 'string' ? msgObj.role : '') ||
        (typeof row.role === 'string' ? row.role : '') ||
        (rowType === 'user.message' ? 'user' : rowType === 'assistant.message' ? 'assistant' : '');

      // 用量条目的模型识别独立于对话角色，兼容 model / modelId 及嵌套 message / data 字段
      const rowModel =
        (typeof msgObj?.model === 'string' && msgObj.model) ||
        (typeof msgObj?.modelId === 'string' && msgObj.modelId) ||
        (typeof dataObj?.model === 'string' && dataObj.model) ||
        (typeof dataObj?.modelId === 'string' && dataObj.modelId) ||
        (typeof row.model === 'string' && row.model) ||
        (typeof row.modelId === 'string' && row.modelId) ||
        '';
      if (rowModel) {
        model = rowModel;
      }

      const contentVal =
        msgObj?.content ?? dataObj?.content ?? row.content ?? (typeof row.message === 'string' ? row.message : undefined);
      const extractedText = MultiAgentLogParser.extractPlainText(contentVal);

      if (role === 'user') {
        turnCount += 1;
        userCharCount += extractedText.length;
        if (!firstPrompt && extractedText) {
          firstPrompt = extractedText;
        }
      } else if (role === 'assistant') {
        assistantCharCount += extractedText.length;
      }

      // 提取单步 Token 用量（支持 OpenAI / Anthropic / Gemini / MessageGraph 多种字段命名）
      const usageCandidate = (msgObj?.usage ?? dataObj?.usage ?? row.usage ?? row.tokens) as unknown;
      const parsedTokens = MultiAgentLogParser.extractUsageNumbers(usageCandidate);
      if (parsedTokens.total > 0) {
        uncachedInput += parsedTokens.uncachedInput;
        cachedInput += parsedTokens.cachedInput;
        outputTokens += parsedTokens.output;
        reasoningTokens += parsedTokens.reasoning;
        peakContextTokens = Math.max(peakContextTokens, parsedTokens.uncachedInput + parsedTokens.cachedInput);

        const stepCost = MultiAgentLogParser.appendPricedUsage(
          bucketMap,
          model,
          parsedTokens,
          ts || updatedAt || startedAt || new Date().toISOString()
        );
        totalCostUsd += stepCost.estimatedCostUsd;
        totalSavedUsd += stepCost.cacheSavedUsd;
      }

      // 流式实时检测工具调用风险，不受工具调用总次数限制
      MultiAgentLogParser.collectToolCallsFromRow(row, msgObj, dataObj, ts, riskTracker);
    });

    if (uncachedInput + cachedInput + outputTokens === 0 && droidSidecarTokens) {
      uncachedInput = droidSidecarTokens.uncached;
      cachedInput = droidSidecarTokens.cached;
      outputTokens = droidSidecarTokens.out;
      const sidecarCost = PricingCalculator.calculateRawCost(model, uncachedInput, cachedInput, outputTokens);
      totalCostUsd = sidecarCost.estimatedCostUsd;
      totalSavedUsd = sidecarCost.cacheSavedUsd;
      FileScanHelper.appendDailyBucket(
        bucketMap,
        updatedAt || startedAt || new Date().toISOString(),
        uncachedInput + cachedInput + outputTokens,
        totalCostUsd,
        totalSavedUsd
      );
    }

    if (scanRes.rowCount === 0 && uncachedInput + cachedInput + outputTokens === 0 && riskTracker.getCallCount() === 0) {
      return null;
    }

    return this.finalizeSummary({
      provider,
      sessionId,
      filePath,
      projectPath,
      model,
      startedAt,
      updatedAt,
      explicitTitle,
      firstPrompt,
      turnCount,
      uncachedInput,
      cachedInput,
      outputTokens,
      reasoningTokens,
      peakContextTokens,
      totalCostUsd,
      totalSavedUsd,
      userCharCount,
      assistantCharCount,
      bucketMap,
      usageTruncated: scanRes.truncated,
      riskTracker,
    });
  }

  /**
   * 解析 Cline / KiloCode / Roo Code 的 ui_messages.json 任务日志
   */
  private parseClineUiMessages(filePath: string, loopThreshold: number): SessionSummary | null {
    try {
      const raw = FileScanHelper.readBoundedJsonFile<unknown>(filePath);
      if (!Array.isArray(raw) || raw.length === 0) return null;

      const sessionId = path.basename(path.dirname(filePath));
      let projectPath = 'unknown';
      let model = 'claude-sonnet-4';
      let startedAt = '';
      let updatedAt = '';
      let firstPrompt = '';
      let turnCount = 0;
      let uncachedInput = 0;
      let cachedInput = 0;
      let outputTokens = 0;
      let peakContextTokens = 0;
      let totalCostUsd = 0;
      let totalSavedUsd = 0;
      let userChars = 0;
      let assistantChars = 0;
      const bucketMap = new Map<string, SessionDailyBucket>();
      const riskTracker = new SessionRiskTracker(sessionId, 'cline', loopThreshold);

      const clineItems = raw as Array<Record<string, unknown>>;
      for (let idx = 0; idx < clineItems.length; idx++) {
        const item = clineItems[idx];
        const ts = MultiAgentLogParser.extractIsoTimestamp(item);
        if (ts) {
          if (!startedAt) startedAt = ts;
          updatedAt = ts;
        }
        const say = typeof item.say === 'string' ? item.say : '';
        const ask = typeof item.ask === 'string' ? item.ask : '';
        const text = typeof item.text === 'string' ? item.text : '';

        if (say === 'task' || say === 'user_feedback') {
          turnCount += 1;
          userChars += text.length;
          if (!firstPrompt && text.trim()) firstPrompt = text.trim();
        } else if (say === 'text') {
          assistantChars += text.length;
        } else if (say === 'api_req_started' && text.startsWith('{')) {
          try {
            const reqInfo = JSON.parse(text) as Record<string, unknown>;
            if (typeof reqInfo.model === 'string' && reqInfo.model) model = reqInfo.model;
            const inp = Math.max(0, Number(reqInfo.tokensIn || 0));
            const cacheWrite = Math.max(0, Number(reqInfo.cacheWrites || 0));
            const cacheRead = Math.max(0, Number(reqInfo.cacheReads || 0));
            const out = Math.max(0, Number(reqInfo.tokensOut || 0));
            const total = inp + cacheWrite + cacheRead + out;
            if (total > 0) {
              uncachedInput += inp + cacheWrite;
              cachedInput += cacheRead;
              outputTokens += out;
              peakContextTokens = Math.max(peakContextTokens, inp + cacheWrite + cacheRead);
              const cost = PricingCalculator.calculateRawCost(model, inp + cacheWrite, cacheRead, out);
              totalCostUsd += cost.estimatedCostUsd;
              totalSavedUsd += cost.cacheSavedUsd;
              FileScanHelper.appendDailyBucket(
                bucketMap,
                ts || updatedAt || startedAt || new Date().toISOString(),
                total,
                cost.estimatedCostUsd,
                cost.cacheSavedUsd
              );
            }
          } catch {
            // 忽略非 JSON 文本
          }
        } else if ((ask === 'command' || say === 'command') && text.trim()) {
          // Cline 确认后执行同一命令会先写 ask='command' 再写 say='command'：跳过紧随同内容 say 的前置 ask，防止调用与风险翻倍
          const nextItem = clineItems[idx + 1];
          if (ask === 'command' && nextItem && nextItem.say === 'command' && nextItem.text === text) {
            continue;
          }
          riskTracker.consume('Bash', text, ts || new Date().toISOString());
        } else if ((ask === 'tool' || say === 'tool') && text.startsWith('{')) {
          const nextItem = clineItems[idx + 1];
          if (ask === 'tool' && nextItem && nextItem.say === 'tool' && nextItem.text === text) {
            continue;
          }
          riskTracker.consume('Read', text, ts || new Date().toISOString());
        }
      }

      return this.finalizeSummary({
        provider: 'cline',
        sessionId,
        filePath,
        projectPath,
        model,
        startedAt,
        updatedAt,
        explicitTitle: '',
        firstPrompt,
        turnCount,
        uncachedInput,
        cachedInput,
        outputTokens,
        reasoningTokens: 0,
        peakContextTokens,
        totalCostUsd,
        totalSavedUsd,
        userCharCount: userChars,
        assistantCharCount: assistantChars,
        bucketMap,
        riskTracker,
      });
    } catch {
      return null;
    }
  }

  /**
   * 解析通用 JSON 单文件会话（Grok / Devin / Kimi / Kiro / Rovo / Jcode / Amp / Continue）
   */
  private parseGenericJsonSession(
    provider: AgentProvider,
    filePath: string,
    loopThreshold: number
  ): SessionSummary | null {
    try {
      const parsed = FileScanHelper.readBoundedJsonFile<unknown>(filePath);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const root = parsed as Record<string, unknown>;

      const baseId = path.basename(filePath, '.json');
      const sessionId =
        (typeof root.sessionId === 'string' && root.sessionId) ||
        (typeof root.session_id === 'string' && root.session_id) ||
        (typeof root.id === 'string' && root.id) ||
        (baseId === 'summary' || baseId === 'state' || baseId === 'metadata'
          ? path.basename(path.dirname(filePath))
          : baseId);

      const projectPath =
        (typeof root.cwd === 'string' && root.cwd) ||
        (typeof root.workspaceDir === 'string' && root.workspaceDir) ||
        (typeof root.directory === 'string' && root.directory) ||
        (typeof root.projectPath === 'string' && root.projectPath) ||
        'unknown';

      let model =
        (typeof root.model === 'string' && root.model) ||
        (typeof root.modelName === 'string' && root.modelName) ||
        MultiAgentLogParser.defaultModelForProvider(provider);

      const startedAt = MultiAgentLogParser.extractIsoTimestamp(root) || '';
      const updatedAt =
        MultiAgentLogParser.extractIsoTimestamp({
          timestamp: root.updatedAt ?? root.updated_at ?? root.lastUpdated ?? root.completedAt,
        }) || startedAt;
      const explicitTitle =
        (typeof root.title === 'string' && root.title.trim()) ||
        (typeof root.name === 'string' && root.name.trim()) ||
        (typeof root.summary === 'string' && root.summary.trim()) ||
        '';

      let firstPrompt = '';
      let turnCount = 0;
      let userChars = 0;
      let assistantChars = 0;
      const riskTracker = new SessionRiskTracker(sessionId, provider, loopThreshold);
      const bucketMap = new Map<string, SessionDailyBucket>();

      const topUsage = MultiAgentLogParser.extractUsageNumbers(
        root.usage ?? root.tokenUsage ?? root.token_usage ?? root.tokens ?? root.metrics
      );
      let uncachedInput = 0;
      let cachedInput = 0;
      let outputTokens = 0;
      let reasoningTokens = 0;
      let totalCostUsd = 0;
      let totalSavedUsd = 0;
      // 顶层 usage 为多轮累计值，仅在子消息存在单步明细时提取真实峰值，否则在 finalizeSummary 按轮数折算
      let peakContextTokens = 0;

      const msgListCandidates = [root.messages, root.history, root.turns, root.steps, root.events];
      for (const candidate of msgListCandidates) {
        if (!Array.isArray(candidate)) continue;
        for (const item of candidate as Array<Record<string, unknown>>) {
          if (!item || typeof item !== 'object') continue;
          const role = typeof item.role === 'string' ? item.role : '';
          const itemMsg =
            item.message && typeof item.message === 'object' && !Array.isArray(item.message)
              ? (item.message as Record<string, unknown>)
              : null;
          const itemData =
            item.data && typeof item.data === 'object' && !Array.isArray(item.data)
              ? (item.data as Record<string, unknown>)
              : null;
          const txt = MultiAgentLogParser.extractPlainText(item.content ?? item.message ?? item.text);
          if (role === 'user') {
            turnCount += 1;
            userChars += txt.length;
            if (!firstPrompt && txt) firstPrompt = txt;
          } else if (role === 'assistant') {
            assistantChars += txt.length;
          }
          // 无 role 的 steps/events 条目也会携带独立 model/modelId，按条目模型独立计费
          const itemModel =
            (typeof itemMsg?.model === 'string' && itemMsg.model) ||
            (typeof itemMsg?.modelId === 'string' && itemMsg.modelId) ||
            (typeof itemData?.model === 'string' && itemData.model) ||
            (typeof itemData?.modelId === 'string' && itemData.modelId) ||
            (typeof item.model === 'string' && item.model) ||
            (typeof item.modelId === 'string' && item.modelId) ||
            '';
          if (itemModel) {
            model = itemModel;
          }
          const stepU = MultiAgentLogParser.extractUsageNumbers(
            itemMsg?.usage ?? itemData?.usage ?? item.usage ?? item.tokens
          );
          const stepTs = MultiAgentLogParser.extractIsoTimestamp(item) || updatedAt || startedAt || new Date().toISOString();
          if (stepU.total > 0) {
            peakContextTokens = Math.max(peakContextTokens, stepU.uncachedInput + stepU.cachedInput);
            uncachedInput += stepU.uncachedInput;
            cachedInput += stepU.cachedInput;
            outputTokens += stepU.output;
            reasoningTokens += stepU.reasoning;
            const cost = MultiAgentLogParser.appendPricedUsage(bucketMap, model, stepU, stepTs);
            totalCostUsd += cost.estimatedCostUsd;
            totalSavedUsd += cost.cacheSavedUsd;
          }
          MultiAgentLogParser.collectToolCallsFromRow(item, itemMsg, itemData, stepTs, riskTracker);
        }
        break;
      }

      // 顶层累计值只补消息明细未覆盖的差额，不重复计费，也不覆盖已有日期和模型。
      const missing = {
        uncachedInput: Math.max(0, topUsage.uncachedInput - uncachedInput),
        cachedInput: Math.max(0, topUsage.cachedInput - cachedInput),
        output: Math.max(0, topUsage.output - outputTokens),
      };
      if (missing.uncachedInput + missing.cachedInput + missing.output > 0) {
        const cost = MultiAgentLogParser.appendPricedUsage(
          bucketMap,
          model,
          missing,
          updatedAt || startedAt || new Date().toISOString()
        );
        totalCostUsd += cost.estimatedCostUsd;
        totalSavedUsd += cost.cacheSavedUsd;
        uncachedInput += missing.uncachedInput;
        cachedInput += missing.cachedInput;
        outputTokens += missing.output;
      }
      reasoningTokens = Math.max(reasoningTokens, topUsage.reasoning);

      return this.finalizeSummary({
        provider,
        sessionId,
        filePath,
        projectPath,
        model,
        startedAt,
        updatedAt,
        explicitTitle,
        firstPrompt,
        turnCount,
        uncachedInput,
        cachedInput,
        outputTokens,
        reasoningTokens,
        peakContextTokens,
        totalCostUsd,
        totalSavedUsd,
        userCharCount: userChars,
        assistantCharCount: assistantChars,
        bucketMap,
        riskTracker,
      });
    } catch {
      return null;
    }
  }

  /** JSON 与 JSONL 共用单条用量定价及按日归集，避免会话最后一个模型覆盖历史。 */
  private static appendPricedUsage(
    buckets: Map<string, SessionDailyBucket>,
    model: string,
    usage: { uncachedInput: number; cachedInput: number; output: number },
    timestamp: string
  ) {
    const cost = PricingCalculator.calculateRawCost(model, usage.uncachedInput, usage.cachedInput, usage.output);
    FileScanHelper.appendDailyBucket(
      buckets, timestamp, usage.uncachedInput + usage.cachedInput + usage.output,
      cost.estimatedCostUsd, cost.cacheSavedUsd
    );
    return cost;
  }

  /**
   * 解析 Aider 的 Markdown 历史对话记录
   */
  private parseAiderHistory(filePath: string): SessionSummary | null {
    try {
      const content = FileScanHelper.readBoundedTextFile(filePath);
      if (!content.trim()) return null;
      const stat = fs.statSync(filePath);
      const userMatches = content.match(/^####\s+.+$/gm) || [];
      const firstPrompt = userMatches[0] ? userMatches[0].replace(/^####\s+/, '').trim() : 'Aider Session';
      const estInput = Math.max(100, Math.round(content.length / 5));
      const estOutput = Math.max(50, Math.round(content.length / 12));
      const model = 'claude-sonnet-4';
      const cost = PricingCalculator.calculateCost(model, estInput, 0, estOutput);
      const updatedAt = stat.mtime.toISOString();
      const dayKey = FileScanHelper.toLocalDateKey(updatedAt);
      const title = FileScanHelper.cleanTitle(firstPrompt, 'Aider · Home');

      const effectiveTurns = Math.max(1, userMatches.length);
      return {
        id: 'aider-home-history',
        provider: 'aider',
        title,
        projectPath: this.homeDir,
        projectName: 'aider-workspace',
        model,
        startedAt: updatedAt,
        updatedAt,
        isActive: Date.now() - stat.mtimeMs < 15 * 60 * 1000,
        turnCount: effectiveTurns,
        toolCallCount: 0,
        inputTokens: estInput,
        cachedInputTokens: 0,
        outputTokens: estOutput,
        reasoningTokens: 0,
        totalTokens: estInput + estOutput,
        contextWindowLimit: PricingCalculator.getRateForModel(model).contextWindow,
        peakContextTokens: Math.round(estInput / effectiveTurns),
        estimatedCostUsd: cost.estimatedCostUsd,
        cacheSavedUsd: 0,
        dailyBuckets: dayKey
          ? [{ date: dayKey, tokens: estInput + estOutput, costUsd: cost.estimatedCostUsd, savedUsd: 0 }]
          : [],
        riskFindings: [],
      };
    } catch {
      return null;
    }
  }

  private finalizeSummary(params: {
    provider: AgentProvider;
    sessionId: string;
    filePath: string;
    projectPath: string;
    model: string;
    startedAt: string;
    updatedAt: string;
    explicitTitle: string;
    firstPrompt: string;
    turnCount: number;
    uncachedInput: number;
    cachedInput: number;
    outputTokens: number;
    reasoningTokens: number;
    peakContextTokens: number;
    totalCostUsd: number;
    totalSavedUsd: number;
    userCharCount: number;
    assistantCharCount: number;
    bucketMap: Map<string, SessionDailyBucket>;
    usageTruncated?: boolean;
    riskTracker: SessionRiskTracker;
  }): SessionSummary | null {
    let mtimeIso = new Date().toISOString();
    let isActive = false;
    try {
      const stat = fs.statSync(params.filePath);
      mtimeIso = stat.mtime.toISOString();
      isActive = Date.now() - stat.mtimeMs < 15 * 60 * 1000;
    } catch {
      // 忽略读取文件状态失败
    }

    let uncachedIn = params.uncachedInput;
    const cachedIn = params.cachedInput;
    let outTok = params.outputTokens;
    let costUsd = params.totalCostUsd;
    let savedUsd = params.totalSavedUsd;

    // 部分本地客户端（如 Cursor agent-transcripts / Continue）不落盘原始 API token 数字，按正文字符数折算兜底
    if (uncachedIn + cachedIn + outTok === 0 && params.userCharCount + params.assistantCharCount > 0) {
      uncachedIn = Math.max(1, Math.round(params.userCharCount / 4));
      outTok = Math.max(1, Math.round(params.assistantCharCount / 4));
      const fallbackCost = PricingCalculator.calculateRawCost(params.model, uncachedIn, 0, outTok);
      costUsd = fallbackCost.estimatedCostUsd;
      savedUsd = fallbackCost.cacheSavedUsd;
      FileScanHelper.appendDailyBucket(
        params.bucketMap,
        params.updatedAt || mtimeIso,
        uncachedIn + outTok,
        costUsd,
        savedUsd
      );
    } else if (uncachedIn + cachedIn + outTok > 0 && costUsd === 0) {
      const calc = PricingCalculator.calculateRawCost(params.model, uncachedIn, cachedIn, outTok);
      costUsd = calc.estimatedCostUsd;
      savedUsd = calc.cacheSavedUsd;
      if (params.bucketMap.size === 0) {
        FileScanHelper.appendDailyBucket(
          params.bucketMap,
          params.updatedAt || mtimeIso,
          uncachedIn + cachedIn + outTok,
          costUsd,
          savedUsd
        );
      } else {
        const firstBucket = params.bucketMap.values().next().value;
        if (firstBucket && firstBucket.costUsd === 0) {
          firstBucket.costUsd = costUsd;
          firstBucket.savedUsd = savedUsd;
        }
      }
    }

    const totalTokens = uncachedIn + cachedIn + outTok;
    if (totalTokens <= 0 && params.riskTracker.getCallCount() === 0) {
      return null;
    }

    const projectName = FileScanHelper.extractProjectName(params.projectPath);
    const label = getAgentCatalogItem(params.provider).label;
    const title = FileScanHelper.cleanTitle(
      params.explicitTitle || params.firstPrompt,
      `${label} · ${projectName}`
    );
    const rateInfo = PricingCalculator.getRateForModel(params.model);
    const finalizedRisks = params.riskTracker.finalizeSummaryFields(projectName, params.sessionId);

    const effectiveTurns = Math.max(1, params.turnCount);
    // 已提取到单步真实峰值时直接采用，绝不用多轮累计输入覆盖；仅汇总无单步明细时按轮数估算单轮均值
    const resolvedPeakContext =
      params.peakContextTokens > 0
        ? params.peakContextTokens
        : Math.round((uncachedIn + cachedIn) / effectiveTurns);

    return {
      id: params.sessionId,
      provider: params.provider,
      title,
      projectPath: params.projectPath,
      projectName,
      model: params.model,
      startedAt: params.startedAt || mtimeIso,
      updatedAt: params.updatedAt || mtimeIso,
      isActive,
      turnCount: effectiveTurns,
      toolCallCount: params.riskTracker.getCallCount(),
      inputTokens: uncachedIn + cachedIn,
      cachedInputTokens: cachedIn,
      outputTokens: outTok,
      reasoningTokens: params.reasoningTokens,
      totalTokens,
      contextWindowLimit: rateInfo.contextWindow,
      peakContextTokens: resolvedPeakContext,
      estimatedCostUsd: Number(costUsd.toFixed(4)),
      cacheSavedUsd: Number(savedUsd.toFixed(4)),
      dailyBuckets: Array.from(params.bucketMap.values()),
      usageTruncated: params.usageTruncated || undefined,
      ...finalizedRisks,
    };
  }

  private getProbePaths(provider: AgentProvider): string[] {
    const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(this.homeDir, '.local', 'share');
    const ideStorage = this.getIdeGlobalStorageRoots();
    switch (provider) {
      case 'claude':
        return [path.join(this.homeDir, '.claude'), path.join(this.homeDir, '.openclaude')];
      case 'codex':
        return [AgentPaths.codexHome(this.homeDir)];
      case 'antigravity':
        return [path.join(this.homeDir, '.gemini')];
      case 'cursor':
        return [path.join(this.homeDir, '.cursor')];
      case 'opencode':
        return [path.join(xdgData, 'opencode'), path.join(this.homeDir, '.config', 'opencode')];
      case 'copilot':
        return [process.env.COPILOT_HOME?.trim() || path.join(this.homeDir, '.copilot')];
      case 'cline':
        return [
          path.join(this.homeDir, '.cline'),
          ...ideStorage.flatMap((g) => [
            path.join(g, 'saoudrizwan.claude-dev'),
            path.join(g, 'kilocode.kilo-code'),
            path.join(g, 'rooveterinaryinc.roo-cline'),
          ]),
        ];
      case 'codebuddy':
        return [
          path.join(this.homeDir, '.codebuddy'),
          path.join(this.homeDir, 'Library', 'Application Support', 'CodeBuddyExtension'),
        ];
      case 'qoder':
        return [path.join(this.homeDir, '.qoder'), path.join(this.homeDir, '.qoder-cn')];
      case 'qwen-code':
        return [path.join(this.homeDir, '.qwen')];
      case 'zcode':
        return [path.join(this.homeDir, '.zcode')];
      case 'kimi':
        return [path.join(this.homeDir, '.kimi-code'), path.join(this.homeDir, '.kimi')];
      case 'trae':
        return [path.join(this.homeDir, '.trae')];
      case 'dsh':
        return [path.join(this.homeDir, '.dsh')];
      case 'grok':
        return [path.join(this.homeDir, '.grok')];
      case 'devin':
        return [path.join(xdgData, 'devin')];
      case 'droid':
        return [path.join(this.homeDir, '.factory')];
      case 'kiro':
        return [path.join(this.homeDir, '.kiro')];
      case 'rovo':
        return [path.join(this.homeDir, '.rovodev')];
      case 'omp':
        return [path.join(this.homeDir, '.omp')];
      case 'pi':
        return [path.join(this.homeDir, '.pi')];
      case 'prime-agent':
        return [path.join(this.homeDir, '.prime')];
      case 'openclaw':
        return [path.join(this.homeDir, '.openclaw')];
      case 'hermes':
        return [path.join(this.homeDir, '.hermes')];
      case 'muse':
        return [path.join(xdgData, 'muse')];
      case 'jcode':
        return [path.join(this.homeDir, '.jcode')];
      case 'goose':
        return [path.join(xdgData, 'goose')];
      case 'amp':
        return [path.join(xdgData, 'amp')];
      case 'continue':
        return [path.join(this.homeDir, '.continue')];
      case 'aider':
        return [path.join(this.homeDir, '.aider.chat.history.md'), path.join(this.homeDir, '.aider.conf.yml')];
      default:
        return [];
    }
  }

  private getIdeGlobalStorageRoots(): string[] {
    const isDefaultHome = this.homeDir === os.homedir();
    const base =
      process.platform === 'darwin'
        ? path.join(this.homeDir, 'Library', 'Application Support')
        : process.platform === 'win32'
          ? (isDefaultHome ? process.env.APPDATA?.trim() : undefined) || path.join(this.homeDir, 'AppData', 'Roaming')
          : path.join(this.homeDir, '.config');
    return ['Code', 'Cursor', 'Windsurf', 'Trae'].map((ide) => path.join(base, ide, 'User', 'globalStorage'));
  }

  private static collectMatchingFiles(
    roots: string[],
    suffix: string,
    predicate: (filePath: string) => boolean,
    maxDepth = 5
  ): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const root of roots) {
      for (const f of FileScanHelper.collectFilesBySuffix(root, suffix, maxDepth)) {
        const resolved = path.resolve(f);
        if (seen.has(resolved) || !predicate(resolved)) continue;
        seen.add(resolved);
        out.push(resolved);
      }
    }
    return out;
  }

  private static defaultModelForProvider(provider: AgentProvider): string {
    switch (provider) {
      case 'grok':
        return 'grok-3';
      case 'kimi':
        return 'kimi-k2';
      case 'qwen-code':
      case 'qoder':
        return 'qwen3-coder';
      case 'zcode':
        return 'glm-4.5';
      case 'dsh':
        return 'deepseek-chat';
      case 'copilot':
        return 'gpt-5';
      default:
        return 'claude-sonnet-4';
    }
  }

  private static inferProjectPathFromFilePath(provider: AgentProvider, filePath: string): string {
    if (provider === 'cursor') {
      const match = /[\\/]\.cursor[\\/]projects[\\/]([^\\/]+)[\\/]/.exec(filePath);
      if (match && match[1]) {
        const parts = match[1].split('-').filter(Boolean);
        return parts.slice(-2).join('/') || match[1];
      }
    }
    return 'unknown';
  }

  private static extractIsoTimestamp(obj: Record<string, unknown>): string {
    return FileScanHelper.normalizeIsoTimestamp(obj.timestamp ?? obj.ts ?? obj.createdAt ?? obj.created_at ?? obj.time);
  }

  private static extractPlainText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const item of content) {
        if (typeof item === 'string') {
          parts.push(item);
        } else if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          if (typeof rec.text === 'string') parts.push(rec.text);
          else if (typeof rec.content === 'string') parts.push(rec.content);
        }
      }
      return parts.join('\n');
    }
    if (content && typeof content === 'object') {
      const rec = content as Record<string, unknown>;
      if (typeof rec.text === 'string') return rec.text;
      if (typeof rec.content === 'string') return rec.content;
      if (Array.isArray(rec.content)) return MultiAgentLogParser.extractPlainText(rec.content);
    }
    return '';
  }

  private static extractUsageNumbers(raw: unknown): {
    uncachedInput: number;
    cachedInput: number;
    output: number;
    reasoning: number;
    total: number;
  } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { uncachedInput: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0 };
    }
    const u = raw as Record<string, unknown>;
    const cacheObj = u.cache && typeof u.cache === 'object' ? (u.cache as Record<string, unknown>) : null;
    const detailsObj =
      u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
        ? (u.prompt_tokens_details as Record<string, unknown>)
        : u.input_tokens_details && typeof u.input_tokens_details === 'object'
          ? (u.input_tokens_details as Record<string, unknown>)
          : null;

    const rawIn = Math.max(
      0,
      Number(u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.promptTokens ?? u.input ?? 0)
    );
    const cacheRead = Math.max(
      0,
      Number(
        u.cache_read_input_tokens ??
          u.cacheRead ??
          u.cacheReadTokens ??
          u.cached_input_tokens ??
          u.cached_tokens ??
          u.cachedTokens ??
          cacheObj?.read ??
          detailsObj?.cached_tokens ??
          0
      )
    );
    const cacheWrite = Math.max(
      0,
      Number(u.cache_creation_input_tokens ?? u.cacheWrite ?? u.cacheWriteTokens ?? cacheObj?.write ?? 0)
    );
    const out = Math.max(
      0,
      Number(u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? u.completionTokens ?? u.output ?? 0)
    );
    const reasoning = Math.max(0, Number(u.reasoning_tokens ?? u.reasoningTokens ?? u.reasoning ?? 0));

    // OpenAI / Responses API 的 prompt_tokens 与 input_tokens+cached_tokens/cached_input_tokens 已包含缓存命中数；
    // Anthropic / MessageGraph 的 cache_read_input_tokens / cache.read 则独立于 input_tokens 之外
    const hasAnthropicSeparateCacheRead =
      u.cache_read_input_tokens !== undefined ||
      u.cacheRead !== undefined ||
      u.cacheReadTokens !== undefined ||
      cacheObj?.read !== undefined;
    const promptIncludesCached =
      !hasAnthropicSeparateCacheRead &&
      (u.prompt_tokens !== undefined ||
        u.promptTokens !== undefined ||
        u.input_tokens_details !== undefined ||
        u.prompt_tokens_details !== undefined ||
        u.cached_tokens !== undefined ||
        u.cached_input_tokens !== undefined ||
        u.cachedTokens !== undefined) &&
      rawIn >= cacheRead;
    const uncachedInput = promptIncludesCached ? Math.max(0, rawIn - cacheRead) : rawIn + cacheWrite;
    const totalOut = out + (u.output_tokens !== undefined && u.reasoning !== undefined ? reasoning : 0);
    const total = uncachedInput + cacheRead + totalOut;
    return { uncachedInput, cachedInput: cacheRead, output: totalOut, reasoning, total };
  }

  private static collectToolCallsFromRow(
    row: Record<string, unknown>,
    msgObj: Record<string, unknown> | null,
    dataObj: Record<string, unknown> | null,
    ts: string,
    riskTracker: SessionRiskTracker
  ): void {
    const rowType = typeof row.type === 'string' ? row.type.toLowerCase() : '';
    if (
      rowType === 'tool.execution_complete' ||
      rowType === 'tool.result' ||
      rowType === 'tool_result'
    ) {
      return;
    }
    const fallbackTs = ts || new Date().toISOString();
    const blocks = msgObj?.content ?? row.content;
    if (Array.isArray(blocks)) {
      for (const b of blocks as Array<Record<string, unknown>>) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'tool_use' || b.type === 'toolCall' || b.type === 'tool-call') {
          const name = typeof b.name === 'string' ? b.name : typeof b.toolName === 'string' ? b.toolName : 'tool';
          const inp = b.input ?? b.arguments ?? b.args ?? {};
          riskTracker.consume(name, typeof inp === 'string' ? inp : JSON.stringify(inp), fallbackTs);
        }
      }
    }
    const toolCallsArr = msgObj?.tool_calls ?? row.tool_calls;
    if (Array.isArray(toolCallsArr)) {
      for (const tc of toolCallsArr as Array<Record<string, unknown>>) {
        const fn = tc?.function && typeof tc.function === 'object' ? (tc.function as Record<string, unknown>) : tc;
        const name = typeof fn?.name === 'string' ? fn.name : 'tool';
        const args = fn?.arguments ?? fn?.input ?? {};
        riskTracker.consume(name, typeof args === 'string' ? args : JSON.stringify(args), fallbackTs);
      }
    }
    if (dataObj && typeof dataObj.toolName === 'string') {
      const args = dataObj.arguments ?? dataObj.input ?? {};
      riskTracker.consume(dataObj.toolName, typeof args === 'string' ? args : JSON.stringify(args), fallbackTs);
    }
  }
}
