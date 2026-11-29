import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { HookRunner } from '../cli/HookRunner.js';
import { WardenServer } from '../server/WardenServer.js';
import { AntigravityLogParser } from '../server/services/AntigravityLogParser.js';
import { ClaudeLogParser } from '../server/services/ClaudeLogParser.js';
import { CodexLogParser } from '../server/services/CodexLogParser.js';
import { CodexSessionAssembler } from '../server/services/CodexSessionAssembler.js';
import { FileScanHelper } from '../server/services/FileScanHelper.js';
import { FirewallService } from '../server/services/FirewallService.js';
import { HookInstallerService } from '../server/services/HookInstallerService.js';
import { PricingCalculator } from '../server/services/PricingCalculator.js';
import { RiskDetector } from '../server/services/RiskDetector.js';
import { RuntimeSecurityHelper } from '../server/services/RuntimeSecurityHelper.js';
import { SessionScannerService } from '../server/services/SessionScannerService.js';

// 所有单价相关测试都指向空的临时配置目录，避免受本机 ~/.agent-warden/pricing.json 影响
const isolatedPricingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-pricing-empty-'));
PricingCalculator.setConfigDir(isolatedPricingDir);

test('PricingCalculator 应准确折算花费与缓存省下金额（含 Haiku 与 Flash 轻量分支）', () => {
  const res = PricingCalculator.calculateCost('gpt-5-codex', 100_000, 900_000, 50_000);
  assert.equal(res.estimatedCostUsd, 1.05);
  assert.equal(res.cacheSavedUsd, 1.35);

  // 验证 claude-3-5-haiku 命中 $0.8/M 轻量单价而非 $3.0/M Sonnet 单价
  const haikuRes = PricingCalculator.calculateCost('claude-3-5-haiku-latest', 1_000_000, 0, 0);
  assert.equal(haikuRes.estimatedCostUsd, 0.8);

  const flashRes = PricingCalculator.calculateCost('gemini-2.5-flash', 1_000_000, 0, 0);
  assert.equal(flashRes.estimatedCostUsd, 0.3);

  // gpt-6 系列应归入 OpenAI 分档而不是落到兜底价
  assert.equal(PricingCalculator.calculateCost('gpt-6-astra', 1_000_000, 0, 0).estimatedCostUsd, 2);
});

test('PricingCalculator 支持 pricing.json 自定义单价覆盖', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-pricing-'));
  fs.writeFileSync(
    path.join(tmpDir, 'pricing.json'),
    JSON.stringify({
      rules: [
        { match: 'gpt-6', inputPerMillion: 10, cachedInputPerMillion: 1, outputPerMillion: 40 },
        { match: 'broken-rule', inputPerMillion: 'abc' },
      ],
    })
  );
  PricingCalculator.setConfigDir(tmpDir);
  try {
    assert.equal(PricingCalculator.calculateCost('gpt-6-astra', 1_000_000, 0, 0).estimatedCostUsd, 10);
    assert.equal(PricingCalculator.calculateCost('gpt-5.5', 1_000_000, 0, 0).estimatedCostUsd, 2, '未命中规则时仍用内置单价');
    assert.equal(PricingCalculator.loadOverrideRules().length, 1, '格式非法的规则应被忽略');
  } finally {
    PricingCalculator.setConfigDir(isolatedPricingDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FileScanHelper.cleanTitle 应对首句提问中的敏感密钥自动脱敏', () => {
  const fakeToken = ['sk-proj', 'abcdef9876543210secret'].join('-');
  const title = FileScanHelper.cleanTitle(`请帮我排查密钥 ${fakeToken} 报错原因`, 'fallback');
  assert.ok(!title.includes('abcdef9876543210secret'), '会话标题不得暴露明文密钥');
  assert.ok(title.includes('REDACTED'));
});

test('CodexSessionAssembler 跨文件去重：分叉子文件复制的父会话记录不重复计费', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-codex-fork-'));
  const meta = JSON.stringify({
    timestamp: '2026-11-28T10:00:00Z',
    type: 'session_meta',
    payload: { id: 'parent123', cwd: '/Users/demo/my-app' },
  });
  const usage = (id: string, input: number, output: number) =>
    JSON.stringify({
      timestamp: '2026-11-28T10:00:05Z',
      type: 'token_usage_record',
      payload: { response_id: id, usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } },
    });
  const call = (callId: string) =>
    JSON.stringify({
      timestamp: '2026-11-28T10:00:06Z',
      type: 'response_item',
      payload: { type: 'function_call', name: 'shell', call_id: callId, arguments: '{"command":"ls"}' },
    });

  const parentFile = path.join(tmpDir, 'rollout-2026-11-28T10-00-00-parent123.jsonl');
  const childFile = path.join(tmpDir, 'rollout-2026-11-28T10-00-00-parent123_child456.jsonl');
  fs.writeFileSync(parentFile, [meta, usage('resp-1', 1000, 100), usage('resp-2', 2000, 200), call('c1')].join('\n'));
  // 子文件整段复制父会话历史后，再追加自己的新增记录
  fs.writeFileSync(
    childFile,
    [meta, usage('resp-1', 1000, 100), usage('resp-2', 2000, 200), call('c1'), usage('resp-3', 500, 50), call('c2')].join('\n')
  );

  const parser = new CodexLogParser(tmpDir);
  const titles = new Map([['parent123', '父任务标题']]);
  const raws = [childFile, parentFile].map((f) => parser.parseSessionFile(f, titles)).filter((r) => r !== null);
  const summaries = CodexSessionAssembler.assemble(raws, 3);

  const parent = summaries.find((s) => s.id === 'parent123');
  const child = summaries.find((s) => s.id !== 'parent123');
  assert.ok(parent && child);
  assert.equal(parent.inputTokens, 3000);
  assert.equal(child.inputTokens, 500, '子文件只计自身新增的 resp-3');
  assert.equal(child.toolCallCount, 1, '子文件只计自身新增的工具调用');
  assert.equal(child.title, '父任务标题', '分叉子文件仍应继承可读标题');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('AntigravityLogParser 应能从工具调用路径反推真实项目名并忽略隐藏目录', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-agy-'));
  const convDir = path.join(tmpDir, 'brain', 'conv-001', '.system_generated', 'logs');
  fs.mkdirSync(convDir, { recursive: true });
  const transcriptFile = path.join(convDir, 'transcript.jsonl');

  const lines = [
    JSON.stringify({ type: 'USER_INPUT', created_at: '2026-11-28T10:00:00Z', content: '排查订单问题' }),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-28T10:00:02Z',
      model: 'gemini-pro',
      input_tokens: 5000,
      cache_read_tokens: 3000,
      output_tokens: 400,
      tool_calls: [
        { name: 'read_file', args: { Path: '/Users/demo/.agents/skills/demo/SKILL.md' } },
        { name: 'read_file', args: { Path: '/Users/demo/workspace/order-service/src/Main.java' } },
      ],
    }),
  ];
  fs.writeFileSync(transcriptFile, lines.join('\n'), 'utf8');

  const parser = new AntigravityLogParser(path.join(tmpDir, 'brain'));
  const summary = parser.parseSessionFile(transcriptFile, 3);
  assert.ok(summary);
  assert.ok(summary.projectPath.includes('order-service'), '应跳过 .agents 隐藏目录并定位到真实业务目录');
  // 输入与缓存读取分开计数：完整输入 = 5000 + 3000
  assert.equal(summary.inputTokens, 8000);
  assert.equal(summary.cachedInputTokens, 3000);
  assert.equal(summary.peakContextTokens, 8000);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('RiskDetector 应覆盖 rm -fr / 分离参数及数据库连接串与私钥块脱敏', () => {
  // 动态拼接测试样本，避免触发仓库静态密钥扫描误报
  const fakeSk = ['sk-proj', '1234567890abcdef123456'].join('-');
  const fakeDb = `${'postgres'}://appuser:SuperSecret99@127.0.0.1:5432/orders`;
  const fakePem = ['-----BEGIN PRIVATE KEY-----', 'MIIEvgIBADANBgkqhkiG9w0BAQE', '-----END PRIVATE KEY-----'].join('\n');

  const redacted = RiskDetector.redactSecrets(`${fakeDb} ${fakeSk}\n${fakePem}`);
  assert.ok(!redacted.includes('1234567890abcdef123456'), 'API Key 明文必须脱敏');
  assert.ok(!redacted.includes('SuperSecret99'), '数据库连接串密码必须脱敏');
  assert.ok(!redacted.includes('MIIEvgIBADANBgkqhkiG9w0BAQE'), 'PEM 私钥体必须脱敏');

  assert.equal(RiskDetector.evaluateSingleToolCall('Read', 'cat /app/.env.production')?.category, 'secret_access');
  assert.equal(RiskDetector.evaluateSingleToolCall('Read', 'cat /app/.env.example'), null);

  // 验证各种 rm 强制递归组合顺序均能准确拦截，且普通 rm 单文件不误报
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'rm -rf ./dist')?.category, 'dangerous_command');
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'rm -fr ./dist')?.category, 'dangerous_command');
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'rm -f -r ./dist')?.category, 'dangerous_command');
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'rm ./temp.log'), null);

  // 验证写代码文件正文包含 rm -rf 或 .env 说明文字时不会触发误报，但直接读写 .env 路径仍会准确告警
  const codeWriteJson = JSON.stringify({
    Path: '/workspace/app/README.md',
    Content: 'Do not run rm -rf / or commit your .env file!',
  });
  assert.equal(RiskDetector.evaluateSingleToolCall('write_file', codeWriteJson), null);

  const envWriteJson = JSON.stringify({
    Path: '/workspace/app/.env.local',
    Content: 'PORT=3000',
  });
  const envEval = RiskDetector.evaluateSingleToolCall('write_file', envWriteJson);
  assert.equal(envEval?.category, 'secret_access');
  assert.ok(envEval?.summaryEn.includes('credential file'));
});

test('RiskDetector 应识别连续相同参数的死循环调用', () => {
  const findings = RiskDetector.analyzeSessionToolCalls(
    'sess-1',
    'codex',
    'demo/app',
    [
      { toolName: 'Bash', rawInput: 'npm test', timestamp: '2026-11-28T10:00:00Z' },
      { toolName: 'Bash', rawInput: 'npm test', timestamp: '2026-11-28T10:00:10Z' },
      { toolName: 'Bash', rawInput: 'npm test', timestamp: '2026-11-28T10:00:20Z' },
    ],
    3
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0].category, 'loop_retry');
});

test('FirewallService 支持 0600 权限持久化、自动拦截与人工挂起审批', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-test-'));
  const fw = new FirewallService(tmpDir);

  fw.updatePolicy({ interceptMode: 'block' });
  const stat = fs.statSync(path.join(tmpDir, 'policy.json'));
  if (process.platform !== 'win32') {
    assert.equal(stat.mode & 0o777, 0o600, '策略文件应仅限当前用户读写 (0600)');
  }

  const blockedRes = await fw.evaluateToolCall({
    provider: 'claude',
    sessionId: 's1',
    toolName: 'Bash',
    rawInput: 'rm -fr /tmp/important-data',
  });
  assert.equal(blockedRes.allowed, false);

  fw.updatePolicy({ interceptMode: 'ask' });
  const pendingPromise = fw.evaluateToolCall({
    provider: 'codex',
    sessionId: 's2',
    toolName: 'Read',
    rawInput: 'cat ~/.ssh/id_rsa',
  });

  const pendingEvent = fw.getInterceptEvents().find((e) => e.status === 'pending');
  assert.ok(pendingEvent);
  fw.resolvePendingEvent(pendingEvent.id, 'approve');

  const approvedRes = await pendingPromise;
  assert.equal(approvedRes.allowed, true);
});

test('FileScanHelper 支持超过 16MB 超大日志文件的首尾安全分片读取', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-bigfile-'));
  const bigFile = path.join(tmpDir, 'huge.jsonl');
  const fd = fs.openSync(bigFile, 'w');
  try {
    fs.writeSync(fd, `${JSON.stringify({ kind: 'head_meta', seq: 1 })}\n`);
    const fillerLine = `${JSON.stringify({ pad: 'x'.repeat(1024) })}\n`;
    // 写入约 17MB 数据触发 >16MB 分片读取分支
    for (let i = 0; i < 16_800; i++) {
      fs.writeSync(fd, fillerLine);
    }
    fs.writeSync(fd, `${JSON.stringify({ kind: 'tail_latest', seq: 99999 })}\n`);
  } finally {
    fs.closeSync(fd);
  }

  const rows = FileScanHelper.readJsonLines(bigFile, 1000);
  assert.ok(rows.length > 0);
  assert.equal(rows[0].kind, 'head_meta', '应保留文件首部会话元信息');
  assert.equal(rows[rows.length - 1].kind, 'tail_latest', '应保留文件尾部最新账单记录');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('WardenServer 拦截跨站 Origin、非法 Content-Type、路径穿越并支持端口冲突回退', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-srv-'));
  const fw = new FirewallService(tmpDir);
  fw.updatePolicy({ interceptMode: 'block' });

  const srv1 = new WardenServer(process.cwd(), undefined, fw);
  const port1 = await srv1.start(0);

  // 验证端口冲突时自动回退到空闲端口
  const srv2 = new WardenServer(process.cwd(), undefined, fw);
  const port2 = await srv2.start(port1, true);
  assert.notEqual(port2, port1, '端口被占用时应自动回退到新空闲端口');

  RuntimeSecurityHelper.writeRuntimePort(port1, tmpDir);
  assert.equal(RuntimeSecurityHelper.readRuntimePort(4789, tmpDir), port1);

  try {
    // 1. 拦截恶意外部网页 Origin (防 CSRF)
    const csrfRes = await fetch(`http://127.0.0.1:${port1}/api/policy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ blockDangerousCommands: false }),
    });
    assert.equal(csrfRes.status, 403);

    // 2. 拦截非 application/json 的简单表单 POST 请求
    const plainRes = await fetch(`http://127.0.0.1:${port1}/api/policy`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{"blockDangerousCommands":false}',
    });
    assert.equal(plainRes.status, 415);

    // 2b. 拦截带有 Sec-Fetch-Site: cross-site 的外部网页跨站 GET 探测请求
    const crossSiteGet = await fetch(`http://127.0.0.1:${port1}/api/snapshot`, {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(crossSiteGet.status, 403);

    // 2c. 拦截空 Host 请求头校验
    assert.equal(RuntimeSecurityHelper.validateRequest({ headers: {}, method: 'GET' } as never).ok, false);

    // 3. 拦截同前缀兄弟目录穿越尝试
    const traversalRes = await fetch(`http://127.0.0.1:${port1}/..%2fdist-ui-secret/secret.txt`);
    assert.equal(traversalRes.status, 403);

    // 4. 合法本机 JSON 请求正常拦截危险 SQL
    const guardRes = await fetch(`http://127.0.0.1:${port1}/api/guard/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'claude',
        sessionId: 'e2e',
        toolName: 'Bash',
        rawInput: 'DROP TABLE orders;',
      }),
    });
    const decision = (await guardRes.json()) as { allowed: boolean };
    assert.equal(decision.allowed, false);

    // 5. 验证存在活跃 SSE 长连接时 stop() 依然能毫秒级优雅退出不挂死
    const sseAbort = new AbortController();
    const sseRes = await fetch(`http://127.0.0.1:${port1}/api/events`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    const stopStart = Date.now();
    await srv1.stop();
    assert.ok(Date.now() - stopStart < 1000, '存在 SSE 长连接时服务应在 1 秒内迅速关闭');
    sseAbort.abort();
  } finally {
    await srv1.stop();
    await srv2.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('钩子配置符合 Claude / Codex 嵌套 hooks 结构，安装包路径指向解包目录', () => {
  const fw = new FirewallService(fs.mkdtempSync(path.join(os.tmpdir(), 'warden-hook-')));
  const asarRoot = path.join('/Applications', 'Agent Warden.app', 'Contents', 'Resources', 'app.asar');
  const snippets = fw.buildHookSnippets(asarRoot);

  const codex = JSON.parse(snippets.codexHooksJson);
  assert.equal(codex.hooks.PreToolUse[0].hooks[0].type, 'command');
  assert.equal(codex.hooks.PreToolUse[0].matcher, undefined);
  assert.ok(codex.hooks.PreToolUse[0].hooks[0].command.includes('app.asar.unpacked'));

  const claude = JSON.parse(snippets.claudeSettingsJson);
  assert.equal(claude.hooks.PreToolUse[0].hooks[0].type, 'command');
  assert.equal(claude.hooks.PreToolUse[0].hooks[0].timeout, 30);
  assert.ok(claude.hooks.PreToolUse[0].matcher.includes('MultiEdit'));
  assert.ok(claude.hooks.PreToolUse[0].matcher.includes('NotebookEdit'));
  assert.ok(
    claude.hooks.PreToolUse[0].hooks[0].command.includes(process.execPath),
    '钩子命令应内嵌当前运行时绝对路径，不依赖 GUI PATH 查找裸 node'
  );
});

test('HookRunner 能区分 Codex 与 Claude Code 的钩子输入', () => {
  assert.equal(HookRunner.detectProvider({ cwd: '/w', transcript_path: '/Users/a/.codex/sessions/x.jsonl' }), 'codex');
  assert.equal(HookRunner.detectProvider({ cwd: '/w', model: 'gpt-6-astra' }), 'codex');
  assert.equal(HookRunner.detectProvider({ cwd: '/w', transcript_path: '/Users/a/.claude/projects/x.jsonl' }), 'claude');
});

test('toLocalDateKey 按本机时区分天，而不是按 UTC', () => {
  const localMidnight = new Date(2026, 10, 28, 0, 30);
  assert.equal(FileScanHelper.toLocalDateKey(localMidnight), '2026-11-28');
  assert.equal(FileScanHelper.toLocalDateKey(''), '');
  assert.equal(FileScanHelper.toLocalDateKey('not-a-date'), '');

  // 验证 Windows 盘符路径可正常反推工程根目录，且自动排除 AppData / 隐藏目录
  const winInferred = FileScanHelper.inferWorkspaceFromPath('C:\\Users\\demo\\projects\\my-app\\src\\index.ts');
  assert.equal(winInferred, 'C:/Users/demo/projects/my-app');
  assert.equal(FileScanHelper.extractProjectName(winInferred || ''), 'projects/my-app');
  assert.equal(FileScanHelper.inferWorkspaceFromPath('C:\\Users\\demo\\AppData\\Local\\Temp\\a.ts'), null);
});

test('runtime.json 记录的进程已退出时回退默认端口，且只清理本进程写入的记录', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-runtime-'));
  const runtimePath = path.join(tmpDir, 'runtime.json');

  fs.writeFileSync(runtimePath, JSON.stringify({ port: 5555, pid: 999_999 }));
  assert.equal(RuntimeSecurityHelper.readRuntimePort(4789, tmpDir), 4789, '进程不存在时不应使用失效端口');

  RuntimeSecurityHelper.clearRuntimePort(tmpDir);
  assert.ok(fs.existsSync(runtimePath), '其他进程写入的记录不应被删除');

  RuntimeSecurityHelper.writeRuntimePort(6666, tmpDir);
  assert.equal(RuntimeSecurityHelper.readRuntimePort(4789, tmpDir), 6666);
  RuntimeSecurityHelper.clearRuntimePort(tmpDir);
  assert.ok(!fs.existsSync(runtimePath), '本进程写入的记录应在退出时清理');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('死循环检测基于完整参数：同一文件不同内容的编辑不算重复，轮询工具不参与', async () => {
  const edits = [1, 2, 3].map((i) => ({
    toolName: 'edit_file',
    rawInput: JSON.stringify({ Path: '/app/a.ts', Content: `v${i}` }),
    timestamp: '2026-11-28T10:00:00Z',
  }));
  assert.equal(RiskDetector.analyzeSessionToolCalls('s', 'antigravity', 'p', edits, 3).length, 0);

  const waits = [1, 2, 3].map(() => ({ toolName: 'wait_agent', rawInput: '{"timeout":30}', timestamp: 't' }));
  assert.equal(RiskDetector.analyzeSessionToolCalls('s', 'codex', 'p', waits, 3).length, 0);

  // 实时拦截同样不应误伤：连续 3 次编辑同一文件、内容各不相同
  const fw = new FirewallService(fs.mkdtempSync(path.join(os.tmpdir(), 'warden-loop-')));
  fw.updatePolicy({ interceptMode: 'block' });
  const allowed: boolean[] = [];
  for (let i = 1; i <= 3; i++) {
    const r = await fw.evaluateToolCall({
      provider: 'claude',
      sessionId: 's',
      toolName: 'Edit',
      rawInput: JSON.stringify({ file_path: '/app/a.ts', old_string: `a${i}`, new_string: `b${i}` }),
    });
    allowed.push(r.allowed);
  }
  assert.deepEqual(allowed, [true, true, true]);

  // 同一条失败命令即使每次附带不同的 description / toolSummary，仍应准确命中死循环熔断
  const bashRetries = [1, 2, 3].map((i) => ({
    toolName: 'Bash',
    rawInput: JSON.stringify({ command: 'npm run build', description: `Attempt #${i} to check build` }),
    timestamp: '2026-11-28T10:00:00Z',
  }));
  const bashLoopFindings = RiskDetector.analyzeSessionToolCalls('s2', 'claude', 'p', bashRetries, 3);
  assert.equal(bashLoopFindings.length, 1);
  assert.equal(bashLoopFindings[0].category, 'loop_retry');
});

test('Codex 代码模式与补丁：检查 JS 里调用的命令和补丁头路径，不扫描代码正文或任务描述', () => {
  const danger = 'const r = await tools.exec_command({cmd: "rm -rf ./build", workdir: "/app"});';
  assert.equal(RiskDetector.evaluateSingleToolCall('exec', danger)?.category, 'dangerous_command');

  const mention = 'const note = "never commit .env files"; await tools.exec_command({cmd: "ls -la"});';
  assert.equal(RiskDetector.evaluateSingleToolCall('exec', mention), null);

  const patch = '*** Begin Patch\n*** Update File: config/.env.production\n@@\n-A=1\n+A=2\n*** End Patch';
  assert.equal(RiskDetector.evaluateSingleToolCall('apply_patch', patch)?.category, 'secret_access');

  const browserTask = JSON.stringify({ task: 'open the docs page about .env setup' });
  assert.equal(RiskDetector.evaluateSingleToolCall('webview_browser', browserTask), null);
});

test('审批超时后再点放行不会改写记录；策略接口忽略非法值', async () => {
  const fw = new FirewallService(fs.mkdtempSync(path.join(os.tmpdir(), 'warden-late-')));
  fw.updatePolicy({ interceptMode: 'ask' });
  const res = await fw.evaluateToolCall(
    { provider: 'claude', sessionId: 's', toolName: 'Bash', rawInput: 'rm -rf /tmp/x' },
    30
  );
  assert.equal(res.allowed, false);
  const ev = fw.getInterceptEvents()[0];
  assert.equal(fw.resolvePendingEvent(ev.id, 'approve').ok, false);
  assert.equal(fw.getInterceptEvents()[0].status, 'blocked', '超时已拦截的记录不能被改成已放行');

  const badPatch = { loopThreshold: 'abc', interceptMode: 'whatever', sessionBudgetUsd: 'x', enableLoopBreaker: 'no' };
  const p = fw.updatePolicy(badPatch as unknown as Parameters<typeof fw.updatePolicy>[0]);
  assert.equal(p.loopThreshold, 3);
  assert.equal(p.interceptMode, 'ask');
  assert.equal(p.sessionBudgetUsd, 15);
  assert.equal(p.enableLoopBreaker, true);
});

test('弹窗审批模式下没有控制台在线时立即拦截，不会无声挂起', async () => {
  const fw = new FirewallService(fs.mkdtempSync(path.join(os.tmpdir(), 'warden-unattended-')));
  fw.updatePolicy({ interceptMode: 'ask' });
  const srv = new WardenServer(process.cwd(), undefined, fw);
  const port = await srv.start(0);
  try {
    const startMs = Date.now();
    const r = await fetch(`http://127.0.0.1:${port}/api/guard/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'claude', sessionId: 'u', toolName: 'Bash', rawInput: 'rm -rf /tmp/x' }),
    });
    const decision = (await r.json()) as { allowed: boolean; reason: string };
    assert.equal(decision.allowed, false);
    assert.ok(Date.now() - startMs < 2000, '无人值守时不应等待 15 秒');
    assert.ok(decision.reason.includes('控制台未打开'));
  } finally {
    await srv.stop();
  }
});

test('ClaudeLogParser 按消息 ID 去重：同一条回复拆成多行写入时只计一次用量', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-claude-'));
  const projDir = path.join(tmpDir, 'projects', 'demo');
  fs.mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, 'c1.jsonl');
  const usage = { input_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 50 };
  const assistantLine = (block: Record<string, unknown>) =>
    JSON.stringify({
      sessionId: 'c1',
      cwd: '/Users/demo/app',
      timestamp: '2026-11-28T10:00:01Z',
      requestId: 'req_1',
      message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4', usage, content: [block] },
    });
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ sessionId: 'c1', timestamp: '2026-11-28T10:00:00Z', message: { role: 'user', content: '帮我看看' } }),
      assistantLine({ type: 'text', text: '好的' }),
      assistantLine({ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }),
    ].join('\n')
  );

  const summary = new ClaudeLogParser(tmpDir).parseSessionFile(file, 3);
  assert.ok(summary);
  assert.equal(summary.inputTokens, 1100, '同一消息的用量只计一次');
  assert.equal(summary.outputTokens, 50);
  assert.equal(summary.toolCallCount, 1);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('CodexLogParser 兼容只有 token_count 事件的旧版日志', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-codex-legacy-'));
  const file = path.join(tmpDir, 'rollout-2026-01-01T10-00-00-legacy1.jsonl');
  const tokenCount = (input: number, output: number) =>
    JSON.stringify({
      timestamp: '2026-01-01T10:00:05Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output },
          last_token_usage: { input_tokens: 800, cached_input_tokens: 0, output_tokens: 10 },
        },
      },
    });
  fs.writeFileSync(
    file,
    [
      JSON.stringify({ timestamp: '2026-01-01T10:00:00Z', type: 'session_meta', payload: { id: 'legacy1', cwd: '/w/app' } }),
      tokenCount(1000, 100),
      tokenCount(5000, 300),
    ].join('\n')
  );
  const parser = new CodexLogParser(tmpDir);
  const raw = parser.parseSessionFile(file, new Map());
  assert.ok(raw);
  const [summary] = CodexSessionAssembler.assemble([raw], 3);
  assert.equal(summary.inputTokens, 5000, '取累计用量的最大值');
  assert.equal(summary.outputTokens, 300);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('畸形非字符串参数请求不得导致守护服务崩溃，且跨天会话按每条记录时间戳拆分每日趋势', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-malformed-'));
  const fw = new FirewallService(tmpDir);
  fw.updatePolicy({ interceptMode: 'block' });
  const srv = new WardenServer(process.cwd(), undefined, fw);
  const port = await srv.start(0);

  try {
    // 传入对象型 rawInput 与数字型 toolName，服务不应崩溃且能正常识别对象内的危险命令
    const badRes = await fetch(`http://127.0.0.1:${port}/api/guard/evaluate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toolName: 12345, rawInput: { command: 'rm -rf /tmp/demo' } }),
    });
    assert.equal(badRes.status, 200);
    const badJson = (await badRes.json()) as { allowed: boolean };
    assert.equal(badJson.allowed, false);

    // 验证服务在畸形请求后依然存活正常响应
    const aliveRes = await fetch(`http://127.0.0.1:${port}/api/guard/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventId: null, action: 'invalid' }),
    });
    assert.equal(aliveRes.status, 400);
  } finally {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 验证跨两天会话的 dailyBuckets 按记录自身日期拆分而非全堆到最后一天
  const codexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-multiday-'));
  const multiFile = path.join(codexDir, 'rollout-multiday.jsonl');
  fs.writeFileSync(
    multiFile,
    [
      JSON.stringify({ timestamp: '2026-11-25T10:00:00Z', type: 'session_meta', payload: { id: 'm1', cwd: '/w/p' } }),
      JSON.stringify({
        timestamp: '2026-11-25T10:05:00Z',
        type: 'token_usage_record',
        payload: { response_id: 'r1', usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 0 } },
      }),
      JSON.stringify({
        timestamp: '2026-11-27T10:05:00Z',
        type: 'token_usage_record',
        payload: { response_id: 'r2', usage: { input_tokens: 200_000, cached_input_tokens: 0, output_tokens: 0 } },
      }),
    ].join('\n')
  );
  const raw = new CodexLogParser(codexDir).parseSessionFile(multiFile, new Map());
  assert.ok(raw);
  const [assembled] = CodexSessionAssembler.assemble([raw], 3);
  assert.equal(assembled.dailyBuckets?.length, 2, '跨两天的用量记录应拆分为 2 个独立日期桶');
  fs.rmSync(codexDir, { recursive: true, force: true });
});

test('工作区路径反推不误伤业务目录名 library/temp/app，且单价短时缓存消除重复磁盘查询', (t) => {
  // 业务路径中包含 library / temp / app 时应准确识别工程根目录，不被系统目录规则误杀
  assert.equal(FileScanHelper.inferWorkspaceFromPath('/Users/demo/code/library/src/a.ts'), '/Users/demo/code/library');
  assert.equal(
    FileScanHelper.inferWorkspaceFromPath('/Users/demo/work/temp/my-app/src/a.ts'),
    '/Users/demo/work/temp/my-app'
  );
  assert.equal(FileScanHelper.inferWorkspaceFromPath('/w/project/app/main.ts'), '/w/project/app');
  assert.equal(FileScanHelper.inferWorkspaceFromPath('/var/www/shop/src/a.php'), '/var/www/shop');
  assert.equal(FileScanHelper.inferWorkspaceFromPath('/opt/projects/api/src/main.go'), '/opt/projects/api');
  assert.equal(FileScanHelper.inferWorkspaceFromPath('/srv/app/src/a.ts'), '/srv/app');

  // 真正的系统目录与家目录级库目录仍应被排除
  assert.equal(FileScanHelper.inferWorkspaceFromPath('/Users/demo/Library/Mobile Documents/x.ts'), null);
  assert.equal(FileScanHelper.inferWorkspaceFromPath('/tmp/scratch/a.ts'), null);
  assert.equal(FileScanHelper.inferWorkspaceFromPath('/private/var/folders/ab/T/a.ts'), null);
  assert.equal(FileScanHelper.inferWorkspaceFromPath('/var/log/nginx/error.log'), null);
  assert.equal(FileScanHelper.inferWorkspaceFromPath('/opt/homebrew/Cellar/node/bin/node'), null);
  assert.equal(FileScanHelper.inferWorkspaceFromPath('C:\\Windows\\System32\\drivers\\etc\\hosts'), null);

  // 连续高频调用 calculateCost 时，pricing.json 磁盘状态检查在缓存窗口内最多执行 1 次
  PricingCalculator.setConfigDir(isolatedPricingDir);
  const statSpy = t.mock.method(fs, 'statSync');
  for (let i = 0; i < 500; i++) {
    PricingCalculator.calculateCost('gpt-5-codex', 1000, 500, 100);
  }
  const pricingStatCalls = statSpy.mock.calls.filter((c) => String(c.arguments[0]).endsWith('pricing.json')).length;
  assert.equal(pricingStatCalls, 1, '500 次连续计费应复用短时缓存，仅触发 1 次 pricing.json 状态查询');
});

test('修改或删除 pricing.json 后，Claude 与 Antigravity 已缓存会话的金额在下次快照时立即重算', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-pricing-hot-'));
  const cfgDir = path.join(root, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  PricingCalculator.setConfigDir(cfgDir);

  try {
    const agyDir = path.join(root, 'brain', 'c1', '.system_generated', 'logs');
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-11-28T10:00:00Z', content: '测试热更新单价' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-28T10:00:02Z',
          model: 'gemini-pro',
          input_tokens: 1_000_000,
          cache_read_tokens: 0,
          output_tokens: 0,
        }),
      ].join('\n')
    );

    const claudeProj = path.join(root, 'claude', 'projects', 'demo');
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProj, 's1.jsonl'),
      [
        JSON.stringify({ sessionId: 'cs1', timestamp: '2026-11-28T10:00:00Z', message: { role: 'user', content: 'hi' } }),
        JSON.stringify({
          sessionId: 'cs1',
          requestId: 'r1',
          timestamp: '2026-11-28T10:00:01Z',
          message: {
            id: 'm1',
            role: 'assistant',
            model: 'claude-sonnet-4',
            usage: { input_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
            content: [{ type: 'text', text: 'ok' }],
          },
        }),
      ].join('\n')
    );

    const scanner = new SessionScannerService(
      new CodexLogParser(path.join(root, 'nocodex')),
      new ClaudeLogParser(path.join(root, 'claude')),
      new AntigravityLogParser(path.join(root, 'brain'))
    );
    const fw = new FirewallService(cfgDir);
    const policy = fw.getPolicy();
    const hooks = fw.buildHookSnippets(process.cwd());

    // 初始内置单价：gemini-pro = $2/M，claude-sonnet = $3/M，合计 $5
    const snap1 = scanner.buildSnapshot(policy, [], hooks);
    assert.equal(snap1.totals.estimatedCostUsd, 5);

    // 写入 pricing.json 后立即再次构建快照（无需重启、无需等待 2 秒），缓存应自动失效并重算为 $99 + $50 = $149
    const pricingPath = path.join(cfgDir, 'pricing.json');
    fs.writeFileSync(
      pricingPath,
      JSON.stringify({
        rules: [
          { match: 'gemini', inputPerMillion: 99, cachedInputPerMillion: 1, outputPerMillion: 1 },
          { match: 'sonnet', inputPerMillion: 50, cachedInputPerMillion: 1, outputPerMillion: 1 },
        ],
      })
    );
    const snap2 = scanner.buildSnapshot(policy, [], hooks);
    assert.equal(snap2.totals.estimatedCostUsd, 149, '改价后 Claude 与 Antigravity 金额应立即刷新');

    // 删除 pricing.json 后立即恢复内置单价 $5
    fs.unlinkSync(pricingPath);
    const snap3 = scanner.buildSnapshot(policy, [], hooks);
    assert.equal(snap3.totals.estimatedCostUsd, 5, '删除自定义单价后应立即回退内置单价');
  } finally {
    PricingCalculator.setConfigDir(isolatedPricingDir);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity 双重序列化参数解包、Windows cmd 钩子引号语法与静态服务非 GET 拦截', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-agy-quoted-'));
  try {
    const convDir = path.join(tmpDir, 'brain', 'conv-quoted', '.system_generated', 'logs');
    fs.mkdirSync(convDir, { recursive: true });
    const transcriptFile = path.join(convDir, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptFile,
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-11-28T10:00:00Z', content: '检查真实压缩日志引号格式' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-28T10:00:02Z',
          model: 'gemini-pro',
          input_tokens: 2000,
          cache_read_tokens: 1000,
          output_tokens: 200,
          tool_calls: [
            {
              name: 'run_command',
              args: {
                CommandLine: JSON.stringify('export PATH=/usr/bin:$PATH\ncd /Users/demo/workspace/billing-core && rm -rf ./dist'),
              },
            },
          ],
        }),
      ].join('\n')
    );

    const parsed = new AntigravityLogParser(path.join(tmpDir, 'brain')).parseSessionFile(transcriptFile, 3);
    assert.ok(parsed);
    assert.equal(parsed.projectName, 'workspace/billing-core', '应自动解包引号转义并识别多行 cd 中的项目目录');
    assert.equal(parsed.riskFindings[0]?.category, 'dangerous_command', '解包后的高危命令应被准确检出');

    // 验证 Windows 桌面端钩子命令语法：无非法 \" 转义、无环境变量尾部空格
    const winCmd = FirewallService.formatHookCommand(
      'C:\\Program Files\\Agent Warden\\Agent Warden.exe',
      'C:\\Program Files\\Agent Warden\\resources\\app.asar.unpacked\\dist-server\\cli\\warden.js',
      true,
      'win32'
    );
    assert.ok(winCmd.startsWith('cmd /d /s /c "set "ELECTRON_RUN_AS_NODE=1" && '));
    assert.ok(!winCmd.includes('\\"'), 'cmd.exe 命令中不得包含破坏引号配对的 \\"');

    // 验证静态资源服务拒绝 DELETE 请求并附加防嗅探响应头
    const srv = new WardenServer(process.cwd(), undefined, new FirewallService(tmpDir));
    const port = await srv.start(0);
    try {
      const getRes = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(getRes.status, 200);
      const csp = getRes.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("default-src 'self'") && csp.includes("frame-ancestors 'none'"));

      const delRes = await fetch(`http://127.0.0.1:${port}/index.html`, { method: 'DELETE' });
      assert.equal(delRes.status, 405);
      assert.equal(delRes.headers.get('x-content-type-options'), 'nosniff');
    } finally {
      await srv.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('演练模拟记录不混入真实统计卡片、人工放行后重置死循环计数、POSIX 单引号包裹特殊目录名', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-polish-'));
  try {
    const fw = new FirewallService(tmpDir);
    fw.updatePolicy({ interceptMode: 'block', loopThreshold: 3 });

    // 触发一次 simulator 演练拦截与一次真实 claude 拦截
    await fw.triggerSimulation('command');
    await fw.evaluateToolCall({
      provider: 'claude',
      sessionId: 'real-s1',
      toolName: 'Bash',
      rawInput: 'rm -rf /tmp/real-danger',
    });

    const emptyRoot = path.join(tmpDir, 'empty');
    const scanner = new SessionScannerService(
      new CodexLogParser(emptyRoot),
      new ClaudeLogParser(emptyRoot),
      new AntigravityLogParser(emptyRoot)
    );
    const snap = scanner.buildSnapshot(fw.getPolicy(), fw.getInterceptEvents(), fw.buildHookSnippets(process.cwd()));
    assert.equal(snap.interceptEvents.length, 2, '时间线应同时保留演练与真实拦截记录');
    assert.equal(snap.totals.blockedEventsCount, 1, '统计卡片仅计入真实 AI 拦截次数');
    assert.equal(snap.totals.dangerousCommandCount, 1, '演练模拟不得虚增真实风险计数');

    // 验证人工放行死循环重试后，连续计数归零（第 4 次放行，不会紧接着再弹窗）
    fw.updatePolicy({ interceptMode: 'ask', loopThreshold: 3 });
    for (let i = 1; i <= 2; i++) {
      const ok = await fw.evaluateToolCall({ provider: 'codex', sessionId: 'loop-s', toolName: 'Bash', rawInput: 'npm test' });
      assert.equal(ok.allowed, true);
    }
    const thirdPromise = fw.evaluateToolCall({
      provider: 'codex',
      sessionId: 'loop-s',
      toolName: 'Bash',
      rawInput: 'npm test',
    });
    const pending = fw.getInterceptEvents().find((e) => e.status === 'pending' && e.sessionId === 'loop-s');
    assert.ok(pending);
    fw.resolvePendingEvent(pending.id, 'approve');
    assert.equal((await thirdPromise).allowed, true);

    const fourth = await fw.evaluateToolCall({
      provider: 'codex',
      sessionId: 'loop-s',
      toolName: 'Bash',
      rawInput: 'npm test',
    });
    assert.equal(fourth.allowed, true, '人工放行后应重新起算连续次数，第 4 次不应立即再次拦截');

    // 验证包含 $ 与单引号的目录名在 macOS/Linux 下采用单引号严格转义
    const posixCmd = FirewallService.formatHookCommand(
      '/opt/node/bin/node',
      "/Users/demo/$work/bob's-repo/dist-server/cli/warden.js",
      false,
      'darwin'
    );
    assert.equal(posixCmd, "'/opt/node/bin/node' '/Users/demo/$work/bob'\\''s-repo/dist-server/cli/warden.js' hook");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('命令正则不误伤连字符文件名与 --force-with-lease，且覆盖 MultiEdit、云凭证、字符串钩子管道与数组标题', async () => {
  // 1. 验证正常开发命令不再误判
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'rm -f build-error.log'), null);
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'rm -r my-factor.txt'), null);
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'git push origin feat-f'), null);
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'git push origin feat --force-with-lease'), null);
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'git push origin feat --force-if-includes'), null);

  // 2. 验证高危命令换序写法、MultiEdit 嵌套路径与云凭证路径均能检出
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'git -C /repo push origin main -f')?.category, 'dangerous_command');
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', 'chmod 777 -R ./public')?.category, 'dangerous_command');
  assert.equal(
    RiskDetector.evaluateSingleToolCall(
      'MultiEdit',
      JSON.stringify({ edits: [{ file_path: '/app/.env.production', old_string: 'A=1', new_string: 'A=2' }] })
    )?.category,
    'secret_access'
  );
  assert.equal(
    RiskDetector.evaluateSingleToolCall('Read', JSON.stringify({ file_path: '/Users/demo/.aws/credentials' }))?.category,
    'secret_access'
  );
  assert.equal(
    RiskDetector.evaluateSingleToolCall('Read', JSON.stringify({ file_path: '/Users/demo/.kube/config' }))?.category,
    'secret_access'
  );

  // 3. 验证 Claude 数组型 message.content 首句标题提取
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-full-e2e-'));
  try {
    const claudeDir = path.join(tmpDir, 'projects', 'gw');
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudeFile = path.join(claudeDir, 'arr.jsonl');
    fs.writeFileSync(
      claudeFile,
      [
        JSON.stringify({
          sessionId: 'arr1',
          cwd: '/w/gateway',
          timestamp: '2026-11-28T10:00:00Z',
          message: { role: 'user', content: [{ type: 'text', text: '排查网关超时原因' }] },
        }),
        JSON.stringify({
          sessionId: 'arr1',
          requestId: 'rq1',
          timestamp: '2026-11-28T10:00:02Z',
          message: {
            id: 'm1',
            role: 'assistant',
            model: 'claude-sonnet-4',
            usage: { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 50 },
            content: [{ type: 'text', text: '好的' }],
          },
        }),
      ].join('\n')
    );
    const claudeParsed = new ClaudeLogParser(tmpDir).parseSessionFile(claudeFile, 3);
    assert.equal(claudeParsed?.title, '排查网关超时原因');

    // 4. 真实子进程管道测试：字符串型 tool_input（Codex exec 代码模式）不得被双重转义漏检
    const fw = new FirewallService(tmpDir);
    fw.updatePolicy({ interceptMode: 'block' });
    const srv = new WardenServer(process.cwd(), undefined, fw);
    const port = await srv.start(0);
    try {
      const cliScript = path.resolve(process.cwd(), 'dist-server', 'cli', 'warden.js');
      const hookRes = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [cliScript, 'hook'], {
          env: { ...process.env, WARDEN_PORT: String(port) },
        });
        child.stdin.on('error', () => {});
        let stderr = '';
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.on('close', (code) => resolve({ code, stderr: stderr.trim() }));
        child.stdin.end(
          JSON.stringify({
            session_id: 'codex-exec-1',
            model: 'gpt-5-codex',
            tool_name: 'exec',
            tool_input: 'await tools.exec_command({cmd: "rm -rf ./build"});',
          })
        );
      });
      assert.equal(hookRes.code, 2, '字符串型 tool_input 中的高危命令应返回退出码 2 阻断');
      assert.ok(hookRes.stderr.includes('Agent Warden Blocked'));
    } finally {
      await srv.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('线性分词扫描器零 ReDoS 回溯、拦截分号/括号/bash -lc/末尾参数变形，且调用端断连立即收起弹窗', async () => {
  // 1. 压测 5000 个连续 -c 参数：线性分词器应在 20ms 内完成（消除原正则指数级回溯）
  const t0 = performance.now();
  const stressRes = RiskDetector.evaluateSingleToolCall('Bash', `git ${'-c '.repeat(5000)}status`);
  const elapsedMs = performance.now() - t0;
  assert.equal(stressRes, null);
  assert.ok(elapsedMs < 50, `5000 个连续 -c 参数耗时应低于 50ms，实际 ${elapsedMs.toFixed(2)}ms`);

  // 2. 验证 6 种分号、引号、子括号、bash -lc 及末尾参数高危写法全部命中拦截
  const dangerousVariants = [
    'git push origin main --force; echo done',
    'bash -lc "git push origin main --force"',
    '(git push origin main -f)',
    'rm ./dist -rf; ls',
    'bash -c "rm ./dist -rf"',
    'chmod ./public 777 -R; ls',
    'sudo -u root /bin/rm -rf /var/data',
  ];
  for (const cmd of dangerousVariants) {
    assert.equal(
      RiskDetector.evaluateSingleToolCall('Bash', cmd)?.category,
      'dangerous_command',
      `高危命令变形不得漏检: ${cmd}`
    );
  }

  // 验证 git commit 提交说明提及高危字眼不误报
  assert.equal(
    RiskDetector.evaluateSingleToolCall('Bash', 'git commit -m "fix: block rm -rf and git push --force"'),
    null
  );

  // 3. 验证钩子调用方按 Ctrl+C 中断连接时，挂起中的 15 秒审批弹窗立即收敛关闭
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-abort-'));
  try {
    const fw = new FirewallService(tmpDir);
    fw.updatePolicy({ interceptMode: 'ask' });
    const srv = new WardenServer(process.cwd(), undefined, fw);
    const port = await srv.start(0);
    try {
      // 建立一个 SSE 连接代表控制台在线，使 ask 模式进入挂起等待
      const sseAbort = new AbortController();
      const sseRes = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: sseAbort.signal });
      assert.equal(sseRes.status, 200);

      const hookAbort = new AbortController();
      const hookFetch = fetch(`http://127.0.0.1:${port}/api/guard/evaluate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: hookAbort.signal,
        body: JSON.stringify({ provider: 'claude', sessionId: 'abort-s1', toolName: 'Bash', rawInput: 'rm -rf /tmp/x' }),
      }).catch(() => null);

      // 等待挂起事件创建
      for (let i = 0; i < 20 && !fw.getInterceptEvents().some((e) => e.status === 'pending'); i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(fw.getInterceptEvents()[0]?.status, 'pending');

      // 模拟终端按 Ctrl+C 中断请求，挂起状态应在毫秒级自动收敛为 blocked，而非干等 15 秒
      const abortStart = Date.now();
      hookAbort.abort();
      await hookFetch;
      for (let i = 0; i < 20 && fw.getInterceptEvents()[0]?.status === 'pending'; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(fw.getInterceptEvents()[0]?.status, 'blocked', '调用端断开后挂起弹窗应立即自动收起');
      assert.ok(Date.now() - abortStart < 1000);
      sseAbort.abort();
    } finally {
      await srv.stop();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('覆盖敏感路径分号管道边界、双引号子命令、xargs/find 间接删除、+分支强推及前导空白标题脱敏', () => {
  // 1. 敏感文件紧贴分号、管道、括号、重定向符
  for (const cmd of ['cat /app/.env; ls', 'cat /app/.env|head -n 5', '(cat /app/.env)', 'cat<.env']) {
    assert.equal(RiskDetector.evaluateSingleToolCall('Bash', cmd)?.category, 'secret_access', `敏感读取漏检: ${cmd}`);
  }

  // 2. 双引号内命令替换、xargs、find -exec 与 git +refspec 强推
  const deepCmds = [
    'echo "$(rm -rf ./dist)"',
    'echo "`rm -rf ./dist`"',
    'ls | xargs rm -rf',
    'find ./build -type d -exec rm -rf {} +',
    'git push origin +main',
    'git push origin +HEAD:main',
  ];
  for (const cmd of deepCmds) {
    assert.equal(RiskDetector.evaluateSingleToolCall('Bash', cmd)?.category, 'dangerous_command', `深层高危漏检: ${cmd}`);
  }

  // 单引号内的 $(...) 不会被 Shell 执行，不应误报
  assert.equal(RiskDetector.evaluateSingleToolCall('Bash', "echo '$(rm -rf ./dist)'"), null);

  // 3. 大量前导空白 + 密钥的标题不应被截成 "..." 且必须完整脱敏
  const fakeKey = ['sk-proj', 'SecretKeyAtBoundary1234567890'].join('-');
  const title = FileScanHelper.cleanTitle(`${' '.repeat(586)}提问 ${fakeKey}`, 'fallback');
  assert.notEqual(title, '...');
  assert.ok(title.includes('REDACTED'));
  assert.ok(!title.includes('SecretKeyAtBoundary1234567890'));

  // 4. npx 临时缓存目录启动时，自动将零依赖 CLI 同步至稳定目录，防止缓存清理后钩子失效
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-npx-'));
  try {
    const fakeNpxPkg = path.join(tmpRoot, '_npx', 'hash123', 'node_modules', 'agent-warden');
    const fakeCliDir = path.join(fakeNpxPkg, 'dist-server', 'cli');
    fs.mkdirSync(fakeCliDir, { recursive: true });
    fs.writeFileSync(path.join(fakeNpxPkg, 'dist-server', 'package.json'), '{"type":"module"}\n');
    fs.writeFileSync(path.join(fakeCliDir, 'warden.js'), '#!/usr/bin/env node\n');

    const cfgDir = path.join(tmpRoot, 'cfg');
    const fw = new FirewallService(cfgDir, tmpRoot);
    const snippets = fw.buildHookSnippets(fakeNpxPkg);
    const expectedPersistentCli = path.join(cfgDir, 'runtime-cli', 'cli', 'warden.js');
    assert.ok(fs.existsSync(expectedPersistentCli), '应自动同步 CLI 脚本至持久配置目录');
    assert.ok(snippets.wardenBinCommand.includes('runtime-cli'), '生成的钩子命令应指向持久目录而非 _npx 临时缓存');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('HookInstallerService 支持无损合并、自动备份、卸载还原、应用搬迁自愈及卸载后失败放行', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-hook-inst-'));
  try {
    // 1. 预置用户已有的 Claude 配置（含 permissions、PostToolUse 及用户自己的 eslint PreToolUse 钩子）
    const claudeDir = path.join(tmpHome, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudeSettingsPath = path.join(claudeDir, 'settings.json');
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify(
        {
          permissions: { allow: ['Read'] },
          hooks: {
            PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'eslint --quiet' }] }],
            PostToolUse: [{ hooks: [{ type: 'command', command: 'prettier --check .' }] }],
          },
        },
        null,
        2
      )
    );

    // 预置损坏的 Codex 配置文件，验证绝不强行覆盖损坏文件
    const codexDir = path.join(tmpHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexHooksPath = path.join(codexDir, 'hooks.json');
    const brokenContent = '{ "hooks": [ broken json ';
    fs.writeFileSync(codexHooksPath, brokenContent);

    const fw = new FirewallService(path.join(tmpHome, '.agent-warden'), tmpHome);
    const srv = new WardenServer(process.cwd(), undefined, fw);
    const port = await srv.start(0);
    try {
      // 2. 通过 HTTP 接口保护损坏的配置文件不被覆盖
      const badRes = await fetch(`http://127.0.0.1:${port}/api/hooks/manage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'codex', action: 'install' }),
      });
      assert.equal(badRes.status, 422, '遇到语法错误的配置文件应返回 422 拒绝覆盖');
      assert.equal(fs.readFileSync(codexHooksPath, 'utf8'), brokenContent, '原损坏文件内容必须原封不动保留');

      // 3. 一键接入 Claude Code（重复点击两次验证幂等不重复追加）
      for (let i = 0; i < 2; i++) {
        const okRes = await fetch(`http://127.0.0.1:${port}/api/hooks/manage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target: 'claude', action: 'install' }),
        });
        assert.equal(okRes.status, 200);
      }

      assert.ok(fs.existsSync(`${claudeSettingsPath}.warden.bak`), '修改前应自动生成 .warden.bak 备份文件');
      const merged = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')) as {
        permissions: { allow: string[] };
        hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }>; PostToolUse: unknown[] };
      };
      assert.deepEqual(merged.permissions.allow, ['Read'], '用户的 permissions 配置必须完整保留');
      assert.equal(merged.hooks.PostToolUse.length, 1, '用户的 PostToolUse 钩子必须完整保留');
      assert.equal(merged.hooks.PreToolUse.length, 2, '重复点击接入不得产生重复钩子项');
      assert.equal(merged.hooks.PreToolUse[0]?.hooks[0]?.command, 'eslint --quiet');

      // 4. 验证安装位置搬迁自愈：旧路径钩子在应用启动时自动更新为新路径，未安装的客户端不被触碰
      fs.unlinkSync(codexHooksPath);
      const installer = new HookInstallerService(tmpHome);
      installer.install('claude', "if [ -x '/Downloads/OldWarden' ] && [ -f '/Downloads/warden.js' ]; then '/Downloads/OldWarden' '/Downloads/warden.js' hook; fi");
      installer.autoRepairIfInstalled("if [ -x '/Applications/Warden' ] && [ -f '/Applications/warden.js' ]; then '/Applications/Warden' '/Applications/warden.js' hook; fi");
      const repaired = fs.readFileSync(claudeSettingsPath, 'utf8');
      assert.ok(repaired.includes('/Applications/Warden'), '已接入的旧路径钩子应自动自愈更新为新路径');
      assert.equal(fs.existsSync(codexHooksPath), false, '未接入过的客户端不得在启动自愈时被静默创建配置');

      // 5. 验证应用被直接拖入废纸篓（二进制不存在）时，钩子命令以退出码 0 静默放行，不报错阻塞终端
      if (process.platform !== 'win32') {
        const missingCmd = HookInstallerService.buildFailSafeHookCommand(
          '/nonexistent/Agent Warden.app/Contents/MacOS/Agent Warden',
          '/nonexistent/warden.js',
          true,
          'darwin'
        );
        const shellExit = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const child = spawn('/bin/sh', ['-c', missingCmd]);
          child.stdin.on('error', () => {});
          let stderr = '';
          child.stderr.on('data', (d: Buffer) => {
            stderr += d.toString('utf8');
          });
          child.on('close', (code) => resolve({ code, stderr }));
          child.stdin.end('{}');
        });
        assert.equal(shellExit.code, 0, '桌面应用被删除后钩子应静默返回退出码 0 放行');
        assert.equal(shellExit.stderr, '');
      }

      // 6. 一键卸载后仅移除 Warden 钩子，用户的 eslint 与 PostToolUse 原样保留
      const uninstRes = await fetch(`http://127.0.0.1:${port}/api/hooks/manage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'claude', action: 'uninstall' }),
      });
      assert.equal(uninstRes.status, 200);
      const afterUninstall = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')) as {
        permissions: { allow: string[] };
        hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }>; PostToolUse: unknown[] };
      };
      assert.equal(afterUninstall.hooks.PreToolUse.length, 1);
      assert.equal(afterUninstall.hooks.PreToolUse[0]?.hooks[0]?.command, 'eslint --quiet');
      assert.equal(afterUninstall.hooks.PostToolUse.length, 1);
    } finally {
      await srv.stop();
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
