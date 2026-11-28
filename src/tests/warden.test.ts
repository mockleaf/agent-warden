import assert from 'node:assert/strict';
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
import { PricingCalculator } from '../server/services/PricingCalculator.js';
import { RiskDetector } from '../server/services/RiskDetector.js';
import { RuntimeSecurityHelper } from '../server/services/RuntimeSecurityHelper.js';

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
