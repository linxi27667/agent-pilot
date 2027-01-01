'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const trace = require('../lib/trace');
const { doctor, inspectHygiene } = require('../lib/automation/doctor');
const { runWorkflow } = require('../lib/automation/workflow');
const { createMcpDispatcher } = require('../lib/automation/mcpServer');

const root = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pilot-v012-'));
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

test('trace redaction strips cookies, Bearer/Basic auth, URL credentials, query secrets, API tokens, and sensitive CLI args', () => {
  const input = {
    url: 'https://alice:SuperSecret99@api.example.com/v1/items?token=tok_abc123456&page=2&api_key=my_key_999',
    headers: {
      Authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
      Cookie: 'sid=topsecretcookie123; theme=dark',
      'X-Custom': 'safe-value',
    },
    password: 'MyPassword!2027',
    note: 'Token ghp_abcdefghijklmnopqrstuvwxyz123456 and Cookie: sid=xyz987654',
  };
  input.self = input;

  const clean = trace.redactValue(input);
  const serialized = JSON.stringify(clean);

  assert.equal(clean.password, '[REDACTED]');
  assert.equal(clean.headers.Authorization, '[REDACTED]');
  assert.equal(clean.headers.Cookie, '[REDACTED]');
  assert.equal(clean.headers['X-Custom'], 'safe-value');
  assert.equal(clean.self, '[Circular]');
  assert.ok(!serialized.includes('SuperSecret99'), 'URL password leaked');
  assert.ok(!serialized.includes('tok_abc123456'), 'Query token leaked');
  assert.ok(!serialized.includes('my_key_999'), 'Query api_key leaked');
  assert.ok(!serialized.includes('eyJhbGciOi'), 'Bearer JWT leaked');
  assert.ok(!serialized.includes('topsecretcookie123'), 'Cookie leaked');
  assert.ok(!serialized.includes('MyPassword!2027'), 'Password leaked');
  assert.ok(!serialized.includes('ghp_abcdefghijklmnopqrstuvwxyz123456'), 'GitHub token leaked');
  assert.ok(!serialized.includes('xyz987654'), 'Inline cookie header leaked');
  assert.ok(clean.url.includes('page=2'), 'Non-secret query param should be preserved');

  const safeArgv = trace.redactArgv([
    'browser', 'fill', '#pw', 'TopSecretInput123',
    '--token', 'secret-tok-val',
    '--cookie=sid=abc123456',
    '--args-json', JSON.stringify({ query: 'hello', api_key: 'hidden-key' }),
  ]);
  const argvJoined = safeArgv.join(' ');
  assert.ok(!argvJoined.includes('TopSecretInput123'));
  assert.ok(!argvJoined.includes('secret-tok-val'));
  assert.ok(!argvJoined.includes('sid=abc123456'));
  assert.ok(!argvJoined.includes('hidden-key'));
  assert.ok(argvJoined.includes('#pw'));
  assert.ok(argvJoined.includes('hello'));
});

test('trace recorder captures latency, target metadata, HTTP/CDP status, preemption events, and workflow steps into JSONL', async () => {
  const traceFile = path.join(tmpDir, 'session.jsonl');
  const recorder = trace.createTraceRecorder({
    filePath: traceFile,
    defaultMeta: { policy: { mode: 'exclusive', readOnly: false } },
  });

  await recorder.wrap({
    command: 'browser snap',
    args: ['browser', 'snap', '--url', 'https://app.example.com?token=secret999'],
  }, async () => ({
    targetId: 'tab-42',
    port: 9224,
    url: 'https://app.example.com/dashboard?token=secret999',
    title: 'Dashboard',
  }));

  await assert.rejects(
    recorder.wrap({
      command: 'desktop chat-send',
      args: ['desktop', 'chat-send', '--stdin'],
    }, async () => {
      const err = new Error('Preempted by user click');
      err.code = 'CHAT_DELIVERY_FAILED';
      err.disposition = { delivery: 'unknown', retry: 'unsafe' };
      err.details = {
        windowId: 'w-9911',
        stopped: { reason: 'user_preempted', trigger: 'user_mouse_click', detail: 'physical mouse button pressed', index: 3 },
      };
      throw err;
    }),
    { code: 'CHAT_DELIVERY_FAILED' },
  );

  // Workflow steps also emit into shared traceRecorder without leaking step values
  const wfSecret = 'workflow-secret-value';
  const deps = {
    createDesktopClient: () => ({}),
    cdp: { resolveConfig: () => ({ strict: false }) },
  };
  await runWorkflow(async ({ step }) => {
    await step('verify-data', async () => wfSecret, (v) => v === wfSecret);
  }, { traceRecorder: recorder }, deps);

  const rawText = fs.readFileSync(traceFile, 'utf8');
  assert.ok(!rawText.includes('secret999'));
  assert.ok(!rawText.includes(wfSecret));

  const parsed = trace.parseTraceJsonl(traceFile);
  assert.equal(parsed.invalidLines.length, 0);
  assert.equal(parsed.events.length, 3);
  assert.equal(parsed.events[0].schemaVersion, trace.TRACE_SCHEMA_VERSION);
  assert.equal(parsed.events[0].target.tabId, 'tab-42');
  assert.equal(parsed.events[0].cdpStatus, 'connected');
  assert.equal(parsed.events[1].preempted, true);
  assert.equal(parsed.events[1].status, 'preempted');
  assert.equal(parsed.events[1].preemption.trigger, 'user_mouse_click');
  assert.equal(parsed.events[1].target.windowId, 'w-9911');
  assert.equal(parsed.events[2].channel, 'workflow');
  assert.equal(parsed.events[2].ok, true);
  assert.equal(parsed.summary.preemptedCount, 1);
  assert.equal(parsed.summary.okCount, 2);
});

test('renderTraceReportHtml and generateTraceReport emit zero-CDN XSS-safe HTML timeline inspector', () => {
  const traceFile = path.join(tmpDir, 'xss-trace.jsonl');
  const htmlFile = path.join(tmpDir, 'report.html');
  const rec = trace.createTraceRecorder({ filePath: traceFile });
  rec.record({
    command: 'site run github health',
    channel: 'site',
    ok: true,
    durationMs: 142.5,
    httpStatus: 200,
    target: { site: 'github', url: 'https://api.github.com/repos/a/b?token=ghp_12345678901234567890' },
    args: { target: 'a/b', authorization: 'Bearer super-secret-jwt-token-12345' },
  });
  rec.record({
    command: 'browser click </script><img src=x onerror=alert(1)>',
    channel: 'browser',
    ok: false,
    durationMs: 88,
    cdpStatus: 'CDP_TARGET_LEASED',
    error: { code: 'CDP_TARGET_LEASED', message: 'Tab locked by </script><b>peer</b>' },
  });

  const out = trace.generateTraceReport({
    tracePath: traceFile,
    outPath: htmlFile,
    title: 'Audit <script>bad()</script> Report',
  });
  assert.equal(out.outPath, htmlFile);
  assert.ok(out.htmlBytes > 2000);
  assert.equal(out.summary.total, 2);
  assert.equal(out.summary.okCount, 1);
  assert.equal(out.summary.errorCount, 1);

  const html = fs.readFileSync(htmlFile, 'utf8');
  // Zero-CDN invariant: no external <script src= or <link rel="stylesheet" href= or cdn URLs
  assert.doesNotMatch(html, /<script[^>]+src\s*=/i);
  assert.doesNotMatch(html, /<link[^>]+href\s*=\s*['"]https?:/i);
  assert.doesNotMatch(html, /fonts\.googleapis\.com|unpkg\.com|jsdelivr\.net|cdnjs\.cloudflare\.com/i);
  // XSS & Secret safety
  assert.ok(!html.includes('<script>bad()</script>'));
  assert.ok(!html.includes('</script><img'));
  assert.ok(!html.includes('ghp_12345678901234567890'));
  assert.ok(!html.includes('super-secret-jwt-token-12345'));
  assert.ok(html.includes('Zero-CDN Replay Inspector'));
  assert.ok(html.includes('Execution Waterfall Timeline'));
});

test('unified doctor --deep checks desktop, CDP endpoints, site conformance, and stale lock/temp hygiene', async () => {
  const lockDir = path.join(tmpDir, 'locks');
  const artifactsDir = path.join(tmpDir, 'artifacts');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });

  // Active lock (current PID, future expiry)
  const liveLock = path.join(lockDir, 'target-9222-live.lock');
  fs.mkdirSync(liveLock);
  fs.writeFileSync(path.join(liveLock, 'owner.json'), JSON.stringify({
    pid: process.pid,
    port: 9222,
    resource: 'target:live',
    expiresAt: Date.now() + 60000,
  }));

  // Stale lock (dead PID) + leftover temp lock dir + stale .tmp file
  const deadLock = path.join(lockDir, 'target-9222-dead.lock');
  fs.mkdirSync(deadLock);
  fs.writeFileSync(path.join(deadLock, 'owner.json'), JSON.stringify({
    pid: 99999999,
    port: 9222,
    resource: 'target:dead',
    expiresAt: Date.now() - 5000,
  }));
  const leftoverDir = path.join(lockDir, 'ui-9222.lock.stale-12345');
  fs.mkdirSync(leftoverDir);
  const oldTmp = path.join(artifactsDir, 'pending.tmp');
  fs.writeFileSync(oldTmp, 'temp');
  const oldTime = new Date(Date.now() - 120000);
  fs.utimesSync(oldTmp, oldTime, oldTime);

  const prevEnv = {
    CDP_HTTP: process.env.CDP_HTTP,
    BROWSER_BRIDGE_REQUIRE_INSTANCE: process.env.BROWSER_BRIDGE_REQUIRE_INSTANCE,
    BROWSER_BRIDGE_EXPECT_PROFILE: process.env.BROWSER_BRIDGE_EXPECT_PROFILE,
    BROWSER_BRIDGE_EXPECT_BROWSER: process.env.BROWSER_BRIDGE_EXPECT_BROWSER,
    BROWSER_BRIDGE_EXPECT_PROXY: process.env.BROWSER_BRIDGE_EXPECT_PROXY,
  };
  process.env.CDP_HTTP = 'http://127.0.0.1:9229';
  process.env.BROWSER_BRIDGE_REQUIRE_INSTANCE = '1';
  process.env.BROWSER_BRIDGE_EXPECT_PROFILE = tmpDir;
  process.env.BROWSER_BRIDGE_EXPECT_BROWSER = 'edge';
  process.env.BROWSER_BRIDGE_EXPECT_PROXY = 'none';

  try {
    const deps = {
      createDesktopClient: () => ({
        adVersion: async () => ({ version: '1.3.3' }),
        adStatus: async () => ({ os: 'windows', permissions: { accessibility: { state: 'granted' } } }),
      }),
      probeCdp: async (endpoint) => ({
        endpoint,
        reachable: true,
        status: 'connected',
        httpStatus: 200,
        latencyMs: 4,
        browserVersion: 'Edg/132.0',
        tabCount: 2,
      }),
      discoverLiveInstances: async () => [
        { scene: 'smoke', port: 9229, browser: 'edge', endpoint: 'http://127.0.0.1:9229' },
      ],
    };

    // Read-only deep doctor reports stale locks without deleting them
    const report = await doctor({
      deep: true,
      readOnly: true,
      lockDir,
      artifactsDir,
      includeUserDir: false,
    }, deps);

    assert.equal(report.ok, true);
    assert.equal(report.status, 'degraded'); // stale locks & temp files cause hygiene warn
    assert.equal(report.desktop.ready, true);
    assert.equal(report.cdp.reachable, true);
    assert.equal(report.cdp.tabCount, 2);
    assert.equal(report.cdp.liveCount, 1);
    assert.equal(report.sites.ok, true);
    assert.ok(report.sites.summary.total >= 10);
    assert.equal(report.hygiene.activeLockCount, 1);
    assert.equal(report.hygiene.staleLockCount, 2);
    assert.equal(report.hygiene.tempFileCount, 1);
    assert.equal(fs.existsSync(deadLock), true, 'Read-only doctor must not delete stale locks');

    // Writable deep doctor with pruneStale cleans dead/leftover locks & old temps, preserving live lock
    const pruned = await doctor({
      deep: true,
      readOnly: false,
      pruneStale: true,
      lockDir,
      artifactsDir,
      includeUserDir: false,
    }, deps);

    assert.equal(pruned.hygiene.ok, true);
    assert.equal(pruned.status, 'healthy');
    assert.equal(pruned.hygiene.pruned.locks.length, 2);
    assert.equal(pruned.hygiene.pruned.tempFiles.length, 1);
    assert.equal(fs.existsSync(liveLock), true, 'Live PID lock must never be pruned');
    assert.equal(fs.existsSync(deadLock), false);
    assert.equal(fs.existsSync(leftoverDir), false);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('CLI supports --trace-out, doctor --deep --json, and trace-report --out report.html end-to-end', () => {
  const cliTrace = path.join(tmpDir, 'cli-run.jsonl');
  const cliReport = path.join(tmpDir, 'cli-report.html');
  const emptyLock = path.join(tmpDir, 'cli-locks');
  const emptyArt = path.join(tmpDir, 'cli-art');
  fs.mkdirSync(emptyLock, { recursive: true });
  fs.mkdirSync(emptyArt, { recursive: true });

  const env = { ...process.env, LOCALAPPDATA: path.join(tmpDir, 'cli-appdata') };
  const run = (args) => spawnSync(process.execPath, [path.join(root, 'cli', 'agent.cjs'), ...args], {
    cwd: root,
    encoding: 'utf8',
    env,
  });

  // 1. Record route command into JSONL with secret URL query param (auto-redacted!)
  const r1 = run(['--trace-out', cliTrace, 'route', '--url', 'https://example.com/app?token=cliSecret777&view=1']);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  assert.equal(JSON.parse(r1.stdout).data.route, 'browser');

  // 2. Run doctor --deep --json with trace recording
  const r2 = run(['--trace-out', cliTrace, 'doctor', '--deep', '--json', '--lock-dir', emptyLock, '--artifacts-dir', emptyArt]);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  const docPayload = JSON.parse(r2.stdout);
  assert.equal(docPayload.ok, true);
  assert.equal(docPayload.data.deep, true);
  assert.ok(docPayload.data.sites && docPayload.data.hygiene && docPayload.data.cdp);

  // 3. Read-only blocks --prune-stale
  const rPruneBlocked = run(['doctor', '--prune-stale', '--lock-dir', emptyLock]);
  assert.equal(rPruneBlocked.status, 1);
  assert.equal(JSON.parse(rPruneBlocked.stdout).error.code, 'READ_ONLY_BLOCKED');

  // 4. Compile trace-report into zero-CDN HTML
  const r3 = run(['trace-report', cliTrace, '--out', cliReport, '--title', 'CLI E2E Trace']);
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  const repPayload = JSON.parse(r3.stdout);
  assert.equal(repPayload.ok, true);
  assert.equal(repPayload.data.summary.total, 2);
  assert.equal(fs.existsSync(cliReport), true);

  const traceContent = fs.readFileSync(cliTrace, 'utf8');
  const htmlContent = fs.readFileSync(cliReport, 'utf8');
  assert.ok(!traceContent.includes('cliSecret777'));
  assert.ok(!htmlContent.includes('cliSecret777'));
  assert.ok(htmlContent.includes('CLI E2E Trace'));
});

test('MCP server exposes pilot_doctor and trace_report with proper read-only boundaries', async () => {
  const isoCfg = path.join(tmpDir, 'mcp-automation.json');
  const mcpTrace = path.join(tmpDir, 'mcp-trace.jsonl');
  const customHtml = path.join(tmpDir, 'mcp-custom.html');
  fs.writeFileSync(isoCfg, '{}', 'utf8');

  const rec = trace.createTraceRecorder({ filePath: mcpTrace });
  rec.record({ command: 'site run github health', channel: 'site', ok: true, durationMs: 25, httpStatus: 200 });

  const roDispatcher = createMcpDispatcher({ readOnly: true, configPath: isoCfg });
  const docRes = await roDispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'pilot_doctor',
      arguments: { deep: false, lockDir: path.join(tmpDir, 'mcp-empty-locks') },
    },
  });
  assert.equal(docRes.result.isError, false);
  const docData = docRes.result.structuredContent.data;
  assert.ok(docData.sites && docData.hygiene && docData.cdp && docData.mcpRuntime);

  // Read-only mode allows summary-only trace_report and blocks custom outPath
  const summaryRes = await roDispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'trace_report', arguments: { tracePath: mcpTrace, writeFile: false, includeHtml: true } },
  });
  assert.equal(summaryRes.result.isError, false);
  assert.equal(summaryRes.result.structuredContent.data.summary.total, 1);
  assert.ok(summaryRes.result.structuredContent.data.html.includes('Zero-CDN Replay Inspector'));

  const blockedWrite = await roDispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'trace_report', arguments: { tracePath: mcpTrace, outPath: customHtml } },
  });
  assert.equal(blockedWrite.result.isError, true);
  assert.equal(blockedWrite.result.structuredContent.error.code, 'READ_ONLY_BLOCKED');

  // Writable dispatcher writes custom outPath cleanly
  const rwDispatcher = createMcpDispatcher({ readOnly: false, configPath: isoCfg });
  const okWrite = await rwDispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'trace_report', arguments: { tracePath: mcpTrace, outPath: customHtml, title: 'MCP Trace' } },
  });
  assert.equal(okWrite.result.isError, false);
  assert.equal(fs.existsSync(customHtml), true);
  assert.ok(fs.readFileSync(customHtml, 'utf8').includes('MCP Trace'));
});
