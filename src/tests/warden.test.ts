import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WardenServer } from '../server/WardenServer.js';
import { AntigravityLogParser } from '../server/services/AntigravityLogParser.js';
import { CodexLogParser } from '../server/services/CodexLogParser.js';
import { FileScanHelper } from '../server/services/FileScanHelper.js';
import { FirewallService } from '../server/services/FirewallService.js';
import { PricingCalculator } from '../server/services/PricingCalculator.js';
import { RiskDetector } from '../server/services/RiskDetector.js';
import { RuntimeSecurityHelper } from '../server/services/RuntimeSecurityHelper.js';

test('PricingCalculator 应准确折算花费与缓存省下金额（含 Haiku 与 Flash 轻量分支）', () => {
  const res = PricingCalculator.calculateCost('gpt-5-codex', 100_000, 900_000, 50_000);
  assert.equal(res.estimatedCostUsd, 1.05);
  assert.equal(res.cacheSavedUsd, 1.35);

  // 验证 claude-3-5-haiku 命中 $0.8/M 轻量单价而非 $3.0/M Sonnet 单价
  const haikuRes = PricingCalculator.calculateCost('claude-3-5-haiku-latest', 1_000_000, 0, 0);
  assert.equal(haikuRes.estimatedCostUsd, 0.8);

  const flashRes = PricingCalculator.calculateCost('gemini-2.5-flash', 1_000_000, 0, 0);
  assert.equal(flashRes.estimatedCostUsd, 0.3);
});

test('FileScanHelper.cleanTitle 应对首句提问中的敏感密钥自动脱敏', () => {
  const fakeToken = ['sk-proj', 'abcdef9876543210secret'].join('-');
  const title = FileScanHelper.cleanTitle(`请帮我排查密钥 ${fakeToken} 报错原因`, 'fallback');
  assert.ok(!title.includes('abcdef9876543210secret'), '会话标题不得暴露明文密钥');
  assert.ok(title.includes('REDACTED'));
});

test('CodexLogParser 分叉子文件应保持独立 ID 且不重复累加父会话累计字数', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-codex-fork-'));
  const forkFile = path.join(tmpDir, 'rollout-2026-11-28-parent123_child456.jsonl');
  const lines = [
    JSON.stringify({
      timestamp: '2026-11-28T10:00:00Z',
      type: 'session_meta',
      payload: { id: 'parent123', cwd: '/Users/demo/my-app' },
    }),
    JSON.stringify({
      timestamp: '2026-11-28T10:00:05Z',
      type: 'token_usage_record',
      payload: {
        response_id: 'resp-child-1',
        usage: { input_tokens: 2000, cached_input_tokens: 1000, output_tokens: 500, reasoning_output_tokens: 0 },
        thread_token_usage: {
          input_tokens: 99000,
          cached_input_tokens: 80000,
          output_tokens: 15000,
          reasoning_output_tokens: 0,
        },
      },
    }),
  ];
  fs.writeFileSync(forkFile, lines.join('\n'), 'utf8');

  const parser = new CodexLogParser(tmpDir);
  const summary = parser.parseSessionFile(forkFile, new Map([['parent123', '父任务标题']]), 3);
  assert.ok(summary);
  assert.notEqual(summary.id, 'parent123', '分叉子文件不应直接复用父 ID');
  assert.equal(summary.title, '父任务标题', '分叉子文件仍应能继承可读标题');
  assert.equal(summary.inputTokens, 2000, '未截断的子文件应只统计自身增量而不重复计入父级 99000');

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
