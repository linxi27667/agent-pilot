'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  SNAPSHOT_DIFF_SCHEMA_VERSION,
  CONTRACT_AUDIT_SCHEMA_VERSION,
  parseSnapshotInput,
  diffSnapshotsStructured,
  generateContractAuditReport,
  renderContractAuditHtml,
} = require('../lib/snapshotAudit');
const { createMcpDispatcher } = require('../lib/automation/mcpServer');

const BEFORE_TEXT_SNAPSHOT = [
  '[Page] "Order Checkout" (https://shop.example/checkout?token=SUPER_SECRET_TOKEN_999)',
  '- navigation "Main Nav"',
  '  - link "Home" [ref=e1]',
  '  - link "Orders" [ref=e2]',
  '- form "Checkout Form"',
  '  - textbox "Recipient Email" [value="buyer@example.com"] [ref=e3]',
  '  - textbox "Phone" [ref=e4]',
  '  - checkbox "Agree Terms" [checked] [ref=e5]',
  '  - button "Save Draft" [ref=e6]',
  '  - button "Submit Order" [ref=e7]',
  '  - button "Apply Coupon" [ref=e8]',
].join('\n');

const AFTER_TEXT_SNAPSHOT = [
  '[Alert] "Session expires in 5 minutes"',
  '[Page] "Order Checkout" (https://shop.example/checkout)',
  '- navigation "Main Nav"',
  '  - link "Home" [ref=e1]',
  '  - button "Orders" [ref=e2]',
  '- form "Checkout Form"',
  '  - textbox "Work Email" [value="buyer@example.com"] [ref=e3]',
  '  - textbox "Phone" [disabled] [ref=e4]',
  '  - checkbox "Agree Terms" [checked] [ref=e5]',
  '  - button "Submit & Pay" [ref=e6]',
  '  - button "Need Help?" [ref=e7]',
].join('\n');

test('parseSnapshotInput parses text trees and structured SnapshotResult JSON cleanly', () => {
  const fromText = parseSnapshotInput(BEFORE_TEXT_SNAPSHOT);
  assert.equal(fromText.title, 'Order Checkout');
  assert.ok(fromText.url.includes('[REDACTED]'), 'Sensitive query param in URL must be redacted');
  assert.ok(!fromText.url.includes('SUPER_SECRET_TOKEN_999'));
  assert.equal(fromText.counts.interactive, 8);
  assert.equal(fromText.counts.forms, 2);
  assert.equal(fromText.counts.buttons, 3);
  assert.equal(fromText.counts.inputs, 2);

  const emailEl = fromText.elements.find((e) => e.refId === 'e3');
  assert.equal(emailEl.role, 'textbox');
  assert.equal(emailEl.name, 'Recipient Email');
  assert.equal(emailEl.parentContext, 'form:Checkout Form');

  const fromJson = parseSnapshotInput({
    url: 'https://app.example/dashboard',
    title: 'Dashboard',
    refs: [
      { refId: 'e1', role: 'button', name: 'Export CSV', loc: 'css:#export-csv' },
      { refId: 'e2', role: 'textbox', name: 'Search', loc: 'css:[data-testid="search-box"]' },
    ],
  });
  assert.equal(fromJson.counts.interactive, 2);
  assert.equal(fromJson.elements[0].stableLoc, 'css:#export-csv');
  assert.equal(fromJson.elements[1].stableLoc, 'css:[data-testid="search-box"]');
});

test('diffSnapshotsStructured returns zero drift on identical snapshots', () => {
  const diff = diffSnapshotsStructured(BEFORE_TEXT_SNAPSHOT, BEFORE_TEXT_SNAPSHOT);
  assert.equal(diff.schemaVersion, SNAPSHOT_DIFF_SCHEMA_VERSION);
  assert.equal(diff.changed, false);
  assert.equal(diff.breaking, false);
  assert.equal(diff.drift_score, 0);
  assert.equal(diff.driftLevel, 'none');
  assert.equal(diff.summary.added, 0);
  assert.equal(diff.summary.removed, 0);
  assert.equal(diff.summary.renamed, 0);
  assert.equal(diff.summary.roleChanged, 0);
  assert.equal(diff.recommendations[0].code, 'NO_BREAKING_DRIFT');
});

test('diffSnapshotsStructured detects added, removed, renamed, role-changed, disabled regressions, and drift_score', () => {
  const diff = diffSnapshotsStructured(BEFORE_TEXT_SNAPSHOT, AFTER_TEXT_SNAPSHOT, {
    selectors: [
      { selector: 'role:link[name="Home"]', critical: false },
      { selector: 'role:link[name="Orders"]', critical: true },
      { selector: 'role:textbox[name="Recipient Email"]', critical: true },
      { selector: 'role:button[name="Apply Coupon"]', critical: false },
      { selector: '@e6', critical: true },
    ],
  });

  assert.equal(diff.changed, true);
  assert.equal(diff.breaking, true);
  assert.ok(diff.drift_score >= 45 && diff.drift_score <= 100, `Expected high/breaking drift_score, got ${diff.drift_score}`);

  // Role change: link "Orders" -> button "Orders"
  assert.ok(
    diff.roleChanged.some((r) => r.before.name === 'Orders' && r.before.role === 'link' && r.after.role === 'button'),
    'Expected link->button role change on Orders',
  );

  // Rename: textbox "Recipient Email" -> "Work Email"
  assert.ok(
    diff.renamed.some((r) => r.before.name === 'Recipient Email' && r.after.name === 'Work Email'),
    'Expected textbox rename Recipient Email -> Work Email',
  );

  // Disabled regression: textbox "Phone" became disabled
  assert.ok(
    diff.stateChanged.some((r) => r.after.name === 'Phone' && r.changes.disabled?.after === true),
    'Expected disabled regression on Phone textbox',
  );
  assert.equal(diff.summary.disabledRegressions, 1);

  // Removed and added elements detected
  assert.ok(diff.removed.length >= 1, 'Expected at least 1 removed button');
  assert.ok(diff.added.length >= 1, 'Expected at least 1 added button');

  // New alert banner detected
  assert.deepEqual(diff.modalOrAlertChanges.alertsAdded, ['Session expires in 5 minutes']);

  // Selector contract audit
  assert.ok(diff.selectorAudit);
  assert.equal(diff.selectorAudit.total, 5);
  assert.equal(diff.selectorAudit.intact, 1); // Home link
  assert.ok(diff.selectorAudit.broken >= 3);

  const ordersSel = diff.selectorAudit.items.find((i) => i.selector === 'role:link[name="Orders"]');
  assert.equal(ordersSel.status, 'broken');
  assert.equal(ordersSel.suggestedSelector, 'role:button[name="Orders"]');

  const emailSel = diff.selectorAudit.items.find((i) => i.selector === 'role:textbox[name="Recipient Email"]');
  assert.equal(emailSel.status, 'broken');
  assert.equal(emailSel.suggestedSelector, 'role:textbox[name="Work Email"]');

  const refSel = diff.selectorAudit.items.find((i) => i.selector === '@e6');
  assert.equal(refSel.status, 'broken');
  assert.match(refSel.reason, /remapped/i);

  // Actionable recommendations generated
  const codes = diff.recommendations.map((r) => r.code);
  assert.ok(codes.includes('CONTRACT_SELECTORS_BROKEN'));
  assert.ok(codes.includes('ACCESSIBILITY_ROLE_DRIFT'));
  assert.ok(codes.includes('ACCESSIBLE_NAME_DRIFT'));
  assert.ok(codes.includes('CONTROL_DISABLED_REGRESSION'));
});

test('diffSnapshotsStructured matches stable css:#id / data-testid across name and role rewrites', () => {
  const beforeJson = {
    url: 'https://portal.example/settings',
    title: 'Settings',
    refs: [
      { refId: 'e1', role: 'button', name: 'Save Changes', loc: 'css:#save-btn' },
      { refId: 'e2', role: 'link', name: 'Export', loc: 'css:[data-testid="export-trigger"]' },
    ],
  };
  const afterJson = {
    url: 'https://portal.example/settings',
    title: 'Settings',
    refs: [
      { refId: 'e1', role: 'button', name: 'Publish Settings', loc: 'css:#save-btn' },
      { refId: 'e2', role: 'button', name: 'Download Report', loc: 'css:[data-testid="export-trigger"]' },
    ],
  };

  const diff = diffSnapshotsStructured(beforeJson, afterJson, {
    selectors: ['css:#save-btn', 'role:button[name="Save Changes"]'],
  });
  assert.equal(diff.summary.removed, 0);
  assert.equal(diff.summary.added, 0);
  assert.equal(diff.summary.renamed, 2);
  assert.equal(diff.summary.roleChanged, 1);
  assert.equal(diff.selectorAudit.intact, 1); // css:#save-btn survived!
  assert.equal(diff.selectorAudit.broken, 1); // role:button[name="Save Changes"] broke!
});

test('generateContractAuditReport emits JSON + zero-CDN XSS-safe HTML audit card with secret redaction', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pilot-audit-'));
  try {
    const outJson = path.join(tmpDir, 'audit.json');
    const outHtml = path.join(tmpDir, 'audit.html');
    const xssTitle = 'Audit </script><img src=x onerror=alert(1)>';
    const secretVal = 'Bearer ' + 'secretTokenValue1234567890';
    const snapA = {
      url: 'https://demo.example/app',
      title: 'Demo',
      refs: [{ refId: 'e1', role: 'textbox', name: 'API Key', value: secretVal }],
    };
    const snapB = {
      url: 'https://demo.example/app',
      title: 'Demo',
      refs: [{ refId: 'e1', role: 'textbox', name: 'Token Input', value: secretVal }],
    };

    const res = generateContractAuditReport({
      before: snapA,
      after: snapB,
      title: xssTitle,
      includeUserDir: false,
      outJsonPath: outJson,
      outHtmlPath: outHtml,
      includeHtml: true,
    });

    assert.equal(res.report.schemaVersion, CONTRACT_AUDIT_SCHEMA_VERSION);
    assert.ok(fs.existsSync(outJson));
    assert.ok(fs.existsSync(outHtml));
    assert.ok(res.report.siteConformance.summary.total >= 5);
    assert.equal(res.report.siteConformance.ok, true);

    const html = fs.readFileSync(outHtml, 'utf8');
    // Zero external CDN references
    assert.ok(!/<script[^>]+src=/i.test(html), 'HTML must not load external scripts');
    assert.ok(!/<link[^>]+href=['"]https?:/i.test(html), 'HTML must not load external stylesheets');
    assert.ok(!/@import\s+url\(/i.test(html), 'HTML must not use CSS @import');

    // XSS safety
    assert.ok(!html.includes('</script><img src=x'), 'Unsafe script breakout must be escaped');
    assert.ok(html.includes('&lt;/script&gt;&lt;img'));

    // Secret redaction in both JSON and HTML
    const rawJson = fs.readFileSync(outJson, 'utf8');
    assert.ok(!rawJson.includes('secretTokenValue1234567890'), 'Bearer token must be redacted in JSON');
    assert.ok(!html.includes('secretTokenValue1234567890'), 'Bearer token must be redacted in HTML');

    // Standalone renderer smoke check
    const standalone = renderContractAuditHtml(res.report);
    assert.ok(standalone.startsWith('<!doctype html>'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI snapshot-diff and contract-audit work completely offline without a browser', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pilot-cli-audit-'));
  const agentCli = path.resolve(__dirname, '..', 'cli', 'agent.cjs');
  try {
    const beforeFile = path.join(tmpDir, 'before.snap.txt');
    const afterFile = path.join(tmpDir, 'after.snap.txt');
    const selFile = path.join(tmpDir, 'selectors.json');
    const outJson = path.join(tmpDir, 'contract-audit.json');
    const outHtml = path.join(tmpDir, 'contract-audit.html');

    fs.writeFileSync(beforeFile, BEFORE_TEXT_SNAPSHOT, 'utf8');
    fs.writeFileSync(afterFile, AFTER_TEXT_SNAPSHOT, 'utf8');
    fs.writeFileSync(selFile, JSON.stringify(['role:link[name="Orders"]', 'role:button[name="Apply Coupon"]']), 'utf8');

    const diffProc = spawnSync(process.execPath, [
      agentCli, 'snapshot-diff', beforeFile, afterFile, '--selectors-file', selFile,
    ], { encoding: 'utf8' });
    assert.equal(diffProc.status, 0, diffProc.stderr || diffProc.stdout);
    const diffOut = JSON.parse(diffProc.stdout);
    assert.equal(diffOut.ok, true);
    assert.equal(diffOut.data.breaking, true);
    assert.ok(diffOut.data.drift_score > 0);
    assert.equal(diffOut.data.selectorAudit.broken, 2);

    const auditProc = spawnSync(process.execPath, [
      agentCli, 'contract-audit',
      '--before', beforeFile,
      '--after', afterFile,
      '--selectors-file', selFile,
      '--out-json', outJson,
      '--out-html', outHtml,
      '--title', 'CLI Offline Audit',
    ], { encoding: 'utf8' });
    assert.equal(auditProc.status, 0, auditProc.stderr || auditProc.stdout);
    const auditOut = JSON.parse(auditProc.stdout);
    assert.equal(auditOut.ok, true);
    assert.equal(auditOut.data.outJsonPath, outJson);
    assert.equal(auditOut.data.outHtmlPath, outHtml);
    assert.ok(fs.existsSync(outJson));
    assert.ok(fs.existsSync(outHtml));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP exposes snapshot_diff and contract_audit with read-only output path enforcement', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pilot-mcp-audit-'));
  try {
    const roMcp = createMcpDispatcher({ readOnly: true });
    const diffCall = await roMcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'snapshot_diff',
        arguments: {
          before: BEFORE_TEXT_SNAPSHOT,
          after: AFTER_TEXT_SNAPSHOT,
          selectors: ['role:link[name="Orders"]'],
        },
      },
    });
    assert.equal(diffCall.result.isError, false);
    assert.equal(diffCall.result.structuredContent.data.breaking, true);
    assert.ok(diffCall.result.structuredContent.data.drift_score > 0);

    // Read-only MCP allows in-memory contract_audit without writing files
    const roAudit = await roMcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'contract_audit',
        arguments: {
          before: BEFORE_TEXT_SNAPSHOT,
          after: AFTER_TEXT_SNAPSHOT,
          skipSiteConformance: true,
          includeHtml: true,
        },
      },
    });
    assert.equal(roAudit.result.isError, false);
    assert.ok(roAudit.result.structuredContent.data.html.includes('Zero-CDN Offline Audit Card'));

    // Read-only MCP refuses custom outHtmlPath
    const blockedWrite = await roMcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'contract_audit',
        arguments: {
          skipSiteConformance: true,
          outHtmlPath: path.join(tmpDir, 'blocked.html'),
        },
      },
    });
    assert.equal(blockedWrite.result.isError, true);
    assert.equal(blockedWrite.result.structuredContent.error.code, 'READ_ONLY_BLOCKED');

    // Writable MCP succeeds writing JSON + HTML files
    const rwMcp = createMcpDispatcher({ readOnly: false });
    const outHtml = path.join(tmpDir, 'allowed.html');
    const rwAudit = await rwMcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'contract_audit',
        arguments: {
          before: BEFORE_TEXT_SNAPSHOT,
          after: AFTER_TEXT_SNAPSHOT,
          outHtmlPath: outHtml,
        },
      },
    });
    assert.equal(rwAudit.result.isError, false);
    assert.ok(fs.existsSync(outHtml));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
