const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const desktopHud = require('../lib/desktop/desktopHud');
const { loadLocalConfig } = require('../lib/automation/config');
const { createDesktopClient } = require('../lib/desktop/agentDesktop');

test('serializeWireEvent formats Chinese HUD capsule, ripple, and target box cleanly', () => {
  const wire = desktopHud.serializeWireEvent({
    text: '微信 · 正在切至「文件传输助手」',
    meta: '切换会话',
    tone: 'busy',
    durationMs: 4500,
    ripple: { x: 120.4, y: 240.6, color: '06b6d4', durationMs: 650 },
    rect: { x: 100, y: 200, width: 180, height: 48, color: '#10b981', durationMs: 700 },
  }, 'abc123def456');

  assert.deepEqual(wire, {
    cmd: 'event',
    ver: 'abc123def456',
    text: '微信 · 正在切至「文件传输助手」',
    meta: '切换会话',
    tone: 'busy',
    durationMs: 4500,
    rx: 120,
    ry: 241,
    rColor: '#06B6D4',
    rDur: 650,
    bx: 100,
    by: 200,
    bw: 180,
    bh: 48,
    bColor: '#10B981',
    bDur: 700,
  });

  const clamped = desktopHud.serializeWireEvent({
    text: 'x'.repeat(200),
    tone: 'invalid-tone',
    durationMs: 10,
    ripple: { x: 5, y: 5, color: 'not-hex', durationMs: 5 },
    rect: { x: 1, y: 1, width: 1, height: 1 },
  }, 'v1');
  assert.equal(clamped.text.length, 120);
  assert.equal(clamped.tone, undefined);
  assert.equal(clamped.durationMs, 300);
  assert.equal(clamped.rColor, undefined);
  assert.equal(clamped.rDur, 180);
  assert.equal(clamped.bw, undefined);
});

test('isDesktopHudEnabled respects env, config flag, and NODE_TEST_CONTEXT guard', () => {
  if (process.platform !== 'win32') {
    assert.equal(desktopHud.isDesktopHudEnabled({}, {}), false);
    return;
  }
  assert.equal(desktopHud.isDesktopHudEnabled({}, {}), true);
  assert.equal(desktopHud.isDesktopHudEnabled({ hud: false }, {}), false);
  assert.equal(desktopHud.isDesktopHudEnabled({}, { ABB_DESKTOP_HUD: '0' }), false);
  assert.equal(desktopHud.isDesktopHudEnabled({}, { BROWSER_BRIDGE_HUD: 'false' }), false);
  assert.equal(desktopHud.isDesktopHudEnabled({}, { NODE_TEST_CONTEXT: 'child' }), false);
  assert.equal(desktopHud.isDesktopHudEnabled({ force: true }, { NODE_TEST_CONTEXT: 'child', ABB_DESKTOP_HUD: '0' }), true);
});

test('loadLocalConfig validates desktop.hud as optional boolean', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abb-hud-cfg-'));
  const cfgPath = path.join(dir, 'automation.json');
  try {
    fs.writeFileSync(cfgPath, JSON.stringify({ desktop: { expectedVersion: '1.3.1', hud: true } }), 'utf8');
    const on = loadLocalConfig({ configPath: cfgPath }, {});
    assert.equal(on.options.hud, true);

    fs.writeFileSync(cfgPath, JSON.stringify({ desktop: { expectedVersion: '1.3.1', hud: false } }), 'utf8');
    const off = loadLocalConfig({ configPath: cfgPath }, {});
    assert.equal(off.options.hud, false);

    fs.writeFileSync(cfgPath, JSON.stringify({ desktop: { hud: 'yes' } }), 'utf8');
    assert.throws(() => loadLocalConfig({ configPath: cfgPath }, {}), { code: 'CONFIG_INVALID' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('native desktop HUD compiles once and renders a valid preview PNG', { skip: process.platform !== 'win32' }, () => {
  const exe1 = desktopHud.ensureDesktopHudCompiled();
  const exe2 = desktopHud.ensureDesktopHudCompiled();
  assert.equal(exe1, exe2);
  assert.ok(fs.existsSync(exe1));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abb-hud-preview-'));
  const pngPath = path.join(dir, 'preview.png');
  try {
    const res = desktopHud.renderDesktopHudPreview(pngPath);
    assert.equal(res.ok, true);
    assert.equal(res.width, 920);
    assert.equal(res.height, 340);
    const buf = fs.readFileSync(pngPath);
    assert.ok(buf.length > 2000, `Expected preview PNG > 2000 bytes, got ${buf.length}`);
    assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agentDesktop batch handles user_preempted cleanly with HUD disabled in test mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abb-hud-batch-'));
  const mockBin = path.join(dir, 'mock-ad.cjs');
  fs.writeFileSync(mockBin, `
    const args = process.argv.slice(2);
    if (args[0] === 'version') {
      console.log(JSON.stringify({ ok: true, data: { version: '1.3.1' } }));
    } else if (args[0] === 'batch' && args[1] === '--help') {
      console.log('--stdin --abort-on-user-input');
    } else if (args[0] === 'batch') {
      console.log(JSON.stringify({
        ok: true,
        data: {
          results: [{ index: 0, command: 'wait', execution: 'not_started', ok: false }],
          total_entries: 1,
          completed_entries: 0,
          not_started_entries: 1,
          stopped: { reason: 'user_preempted', index: 0 },
          elapsed_ms: 12,
        },
      }));
    }
  `, 'utf8');
  try {
    const client = createDesktopClient({
      mode: 'exclusive',
      readOnly: false,
      binaryPath: process.execPath,
      binaryArgs: [mockBin],
      expectedVersion: '1.3.1',
      hud: false,
    });
    const res = await client.adBatch([{ command: 'wait', ms: 10 }]);
    assert.equal(res.stopped.reason, 'user_preempted');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
