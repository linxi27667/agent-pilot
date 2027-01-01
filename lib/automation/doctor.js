'use strict';

/**
 * Unified Stack Health & Session Diagnostic Engine (`lib/automation/doctor.js`).
 *
 * Inspects all four layers of the agent-pilot stack in a single structured call:
 * 1. Desktop bridge health (`agent-desktop`, Win32 desktop isolation, OCR, HUD)
 * 2. Browser CDP endpoints & live dedicated sessions (loopback 127.0.0.1 only)
 * 3. Site adapter contract compliance (offline conformance & security invariants)
 * 4. Lock directory & temp/artifact hygiene (active leases vs stale locks/temps)
 */

const fs = require('node:fs');
const path = require('node:path');
const { normalizeOptions, serializeError } = require('./errors');

const DEFAULT_STALE_ARTIFACT_AGE_MS = 7 * 24 * 60 * 60 * 1000;

async function defaultProbeCdp(endpoint, timeoutMs = 800) {
  const base = String(endpoint || '').replace(/\/+$/, '');
  const started = Date.now();
  try {
    const verRes = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    const latencyMs = Date.now() - started;
    if (!verRes.ok) {
      return {
        endpoint: base,
        reachable: false,
        status: 'http_error',
        httpStatus: verRes.status,
        latencyMs,
      };
    }
    const ver = await verRes.json();
    let tabCount = null;
    try {
      const listRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
      if (listRes.ok) {
        const list = await listRes.json();
        if (Array.isArray(list)) {
          tabCount = list.filter((t) => t && t.type === 'page' && !String(t.url || '').startsWith('devtools://')).length;
        }
      }
    } catch {}
    return {
      endpoint: base,
      reachable: true,
      status: 'connected',
      httpStatus: verRes.status,
      latencyMs,
      browserVersion: ver?.Browser || null,
      protocolVersion: ver?.['Protocol-Version'] || null,
      tabCount,
    };
  } catch (err) {
    return {
      endpoint: base,
      reachable: false,
      status: 'unreachable',
      httpStatus: null,
      latencyMs: Date.now() - started,
      error: err?.name === 'TimeoutError' ? 'timeout' : (err?.code || 'connect_failed'),
    };
  }
}

function inspectHygiene(options = {}) {
  const concurrency = require('../cdp/concurrency');
  const lockDir = options.lockDir ? path.resolve(options.lockDir) : concurrency.resolveLockDir();
  const artifactsDir = options.artifactsDir
    ? path.resolve(options.artifactsDir)
    : path.resolve(__dirname, '..', '..', 'artifacts');
  const now = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const staleArtifactAgeMs = Math.max(60000, Number(options.staleArtifactAgeMs) || DEFAULT_STALE_ARTIFACT_AGE_MS);
  const canPrune = Boolean(options.pruneStale) && options.readOnly === false;

  const activeLocks = [];
  const staleLocks = [];
  const prunedLocks = [];

  if (fs.existsSync(lockDir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(lockDir, { withFileTypes: true });
    } catch {}
    for (const ent of entries) {
      const fullPath = path.join(lockDir, ent.name);
      const isLeftover = /\.(?:stale|releasing)-/.test(ent.name);
      const isLock = ent.name.endsWith('.lock');
      if (!isLock && !isLeftover) continue;

      if (isLeftover) {
        staleLocks.push({ name: ent.name, reason: 'leftover_temp_lock' });
        if (canPrune) {
          try {
            fs.rmSync(fullPath, { recursive: true, force: true });
            prunedLocks.push(ent.name);
          } catch {}
        }
        continue;
      }

      const ownerFile = path.join(fullPath, 'owner.json');
      let owner = null;
      try {
        owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
      } catch {}

      if (!owner) {
        let ageMs = 0;
        try { ageMs = now - fs.statSync(fullPath).mtimeMs; } catch {}
        if (ageMs >= 1000) {
          staleLocks.push({ name: ent.name, reason: 'missing_owner', ageMs: Math.round(ageMs) });
          if (canPrune) {
            try {
              fs.rmSync(fullPath, { recursive: true, force: true });
              prunedLocks.push(ent.name);
            } catch {}
          }
        } else {
          activeLocks.push({ name: ent.name, resource: ent.name, pid: null });
        }
        continue;
      }

      const alive = concurrency.isProcessAlive(owner.pid);
      const expired = Number.isFinite(owner.expiresAt) && now > owner.expiresAt;
      if (!alive || expired) {
        staleLocks.push({
          name: ent.name,
          resource: owner.resource || ent.name,
          pid: owner.pid ?? null,
          reason: !alive ? 'dead_pid' : 'expired_ttl',
        });
        if (canPrune) {
          try {
            fs.rmSync(fullPath, { recursive: true, force: true });
            prunedLocks.push(ent.name);
          } catch {}
        }
      } else {
        activeLocks.push({
          name: ent.name,
          resource: owner.resource || ent.name,
          pid: owner.pid,
          port: owner.port ?? null,
          ownerTag: owner.ownerTag || '',
        });
      }
    }
  }

  let tempFiles = [];
  let staleArtifactCount = 0;
  let totalArtifactFiles = 0;
  let totalArtifactBytes = 0;
  const prunedTempFiles = [];

  if (fs.existsSync(artifactsDir)) {
    let entries = [];
    try {
      entries = fs.readdirSync(artifactsDir, { withFileTypes: true });
    } catch {}
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      totalArtifactFiles += 1;
      const fullPath = path.join(artifactsDir, ent.name);
      let stat;
      try { stat = fs.statSync(fullPath); } catch { continue; }
      totalArtifactBytes += stat.size;
      const ageMs = now - stat.mtimeMs;
      if (/\.tmp$/i.test(ent.name) || /^_tmp_/i.test(ent.name)) {
        tempFiles.push({ name: ent.name, bytes: stat.size, ageMs: Math.round(ageMs) });
        if (canPrune && ageMs > 60000) {
          try {
            fs.unlinkSync(fullPath);
            prunedTempFiles.push(ent.name);
          } catch {}
        }
      } else if (ageMs > staleArtifactAgeMs) {
        staleArtifactCount += 1;
      }
    }
  }

  const remainingStaleLocks = staleLocks.length - prunedLocks.length;
  const ok = remainingStaleLocks === 0 && (tempFiles.length - prunedTempFiles.length) === 0;

  return {
    ok,
    lockDir,
    activeLockCount: activeLocks.length,
    staleLockCount: staleLocks.length,
    activeLocks,
    staleLocks,
    artifactsDir,
    totalArtifactFiles,
    totalArtifactBytes,
    staleArtifactCount,
    tempFileCount: tempFiles.length,
    tempFiles: tempFiles.slice(0, 20),
    ...(canPrune ? { pruned: { locks: prunedLocks, tempFiles: prunedTempFiles } } : {}),
  };
}

async function doctor(options = {}, dependencies = {}) {
  const policy = normalizeOptions(options);
  const deep = Boolean(options.deep);
  const strict = Boolean(options.strict);
  const createAutomation = dependencies.createAutomation || require('./index').createAutomation;
  const desktop = createAutomation(policy, dependencies).desktop;

  // 1. Desktop Bridge Health
  const desktopReport = { available: false, ready: false };
  try {
    desktopReport.version = await desktop.adVersion();
    desktopReport.available = true;
    const status = await desktop.adStatus();
    desktopReport.platform = status.platform || status.os;
    const accessibility = status.accessibility || status.permissions?.accessibility;
    desktopReport.accessibility = accessibility?.state || accessibility || 'unknown';
    desktopReport.ready = ['granted', 'not_required'].includes(desktopReport.accessibility);
  } catch (error) {
    desktopReport.ready = false;
    if (error.code === 'DESKTOP_VERSION_MISMATCH' || error.code === 'AGENT_DESKTOP_VERSION_MISMATCH') {
      desktopReport.available = true;
    }
    desktopReport.error = serializeError(error);
  }
  if (process.platform === 'win32' && !dependencies.createDesktopClient) {
    try {
      const desktopHud = require('../desktop/desktopHud');
      desktopReport.hudEnabled = desktopHud.isDesktopHudEnabled({ hud: policy.hud });
      desktopReport.hudVersion = desktopHud.HUD_VERSION;
    } catch {}
    try {
      const winHelper = require('../desktop/winHelper');
      desktopReport.helperVersion = winHelper.HELPER_VERSION || null;
      const envInfo = await winHelper.inspectDesktopEnvironment({ timeoutMs: 4000 });
      desktopReport.threadDesktop = envInfo.threadDesktop || null;
      desktopReport.isInteractiveDefaultDesktop = Boolean(envInfo.isInteractiveDefaultDesktop);
      desktopReport.ocrLanguages = envInfo.ocrLanguages || [];
      desktopReport.ocrReady = Array.isArray(envInfo.ocrLanguages) && envInfo.ocrLanguages.length > 0;
      if (!envInfo.isInteractiveDefaultDesktop && envInfo.threadDesktop) {
        desktopReport.isolationNotice = `Process runs on isolated Win32 desktop "${envInfo.threadDesktop}"; apps on WinSta0\\Default are not visible inside this sandbox.`;
      }
    } catch {}
  }
  desktopReport.pid = process.pid;

  // 2. Browser Config & CDP Endpoint Health
  let browser;
  let configuredEndpoint = null;
  try {
    const config = require('../cdp/config').resolveConfig();
    browser = {
      configured: Boolean(config.strict && config.profile && config.browser && config.proxy && !config.attachExisting),
    };
    if (browser.configured) {
      configuredEndpoint = config.endpoint;
      browser = { ...browser, endpoint: config.endpoint, browser: config.browser, port: config.port };
    }
  } catch {
    browser = { configured: false, error: 'Invalid browser identity configuration' };
  }

  const probeCdp = dependencies.probeCdp || defaultProbeCdp;
  const cdpReport = {
    configured: Boolean(browser.configured),
    endpoint: configuredEndpoint,
    status: browser.configured ? 'not_probed' : 'unconfigured',
    reachable: false,
  };
  if (configuredEndpoint && (deep || dependencies.probeCdp)) {
    const probe = await probeCdp(configuredEndpoint, Math.min(2000, Number(options.probeTimeoutMs) || 800));
    Object.assign(cdpReport, probe);
  }
  if (deep) {
    const discoverFn = dependencies.discoverLiveInstances || require('../cdp/scene').discoverLiveDedicatedInstances;
    try {
      const liveInstances = await discoverFn(options.env || process.env);
      cdpReport.liveInstances = Array.isArray(liveInstances) ? liveInstances : [];
      cdpReport.liveCount = cdpReport.liveInstances.length;
    } catch {
      cdpReport.liveInstances = [];
      cdpReport.liveCount = 0;
    }
  }

  // 3. Site Adapter Contract Compliance (always offline & fast)
  const doctorSitesFn = dependencies.doctorSites || require('../sites/conformance').doctorSites;
  let sitesReport;
  try {
    const siteDoc = doctorSitesFn({
      strict,
      sitesDir: options.sitesDir,
      includeUserDir: options.includeUserDir,
    });
    sitesReport = {
      ok: Boolean(siteDoc.ok),
      strict,
      summary: siteDoc.conformance?.summary || { total: 0, passed: 0, failed: 0, warningCount: 0, errorCount: 0 },
      securityInvariants: siteDoc.securityInvariants || null,
      failedSites: (siteDoc.conformance?.adapters || [])
        .filter((a) => !(strict ? a.strictOk : a.ok))
        .map((a) => ({ site: a.site, errors: a.errors, warnings: a.warnings })),
      ...(deep ? { adapters: siteDoc.conformance?.adapters || [] } : {}),
    };
  } catch (err) {
    sitesReport = {
      ok: false,
      strict,
      error: serializeError(err),
    };
  }

  // 4. Stale Lock & Temp Hygiene
  const hygiene = inspectHygiene({
    lockDir: options.lockDir,
    artifactsDir: options.artifactsDir,
    staleArtifactAgeMs: options.staleArtifactAgeMs,
    nowMs: options.nowMs,
    pruneStale: options.pruneStale,
    readOnly: policy.readOnly,
  });

  // 5. Unified Checks & Recommendations
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]) || 0;
  const checks = [
    {
      id: 'runtime-node',
      area: 'runtime',
      status: nodeMajor >= 22 ? 'pass' : 'fail',
      detail: `Node.js ${process.versions.node}`,
    },
    {
      id: 'desktop-bridge',
      area: 'desktop',
      status: desktopReport.ready ? 'pass' : (desktopReport.available ? 'warn' : 'fail'),
      detail: desktopReport.ready
        ? `agent-desktop ready (${desktopReport.accessibility})`
        : (desktopReport.error?.code || 'desktop bridge not ready'),
    },
    {
      id: 'cdp-endpoint',
      area: 'browser',
      status: !browser.configured
        ? 'warn'
        : (cdpReport.status === 'not_probed' ? 'pass' : (cdpReport.reachable ? 'pass' : 'fail')),
      detail: !browser.configured
        ? 'No dedicated CDP scene configured in env/config (pass --scene <name>)'
        : (cdpReport.reachable
          ? `Connected to ${cdpReport.endpoint} (${cdpReport.tabCount ?? '?'} page tab(s))`
          : (cdpReport.status === 'not_probed'
            ? `Configured ${configuredEndpoint} (run doctor --deep to probe live endpoint)`
            : `Endpoint ${configuredEndpoint} unreachable (${cdpReport.error || cdpReport.status})`)),
    },
    {
      id: 'site-adapters',
      area: 'sites',
      status: sitesReport.ok ? 'pass' : 'fail',
      detail: sitesReport.summary
        ? `${sitesReport.summary.passed}/${sitesReport.summary.total} adapters compliant (${sitesReport.summary.warningCount} warning(s), ${sitesReport.summary.errorCount} error(s))`
        : 'Site conformance check failed',
    },
    {
      id: 'lock-temp-hygiene',
      area: 'hygiene',
      status: hygiene.ok ? 'pass' : 'warn',
      detail: `${hygiene.activeLockCount} active lock(s), ${hygiene.staleLockCount} stale lock(s), ${hygiene.tempFileCount} temp file(s)`,
    },
  ];

  const recommendations = [];
  if (nodeMajor < 22) recommendations.push('Upgrade Node.js to >= 22.');
  if (!desktopReport.ready) {
    recommendations.push('Verify agent-desktop binary path and accessibility permissions via automation.json or AGENT_DESKTOP_BIN.');
  }
  if (desktopReport.isolationNotice) {
    recommendations.push(desktopReport.isolationNotice);
  }
  if (browser.configured && cdpReport.status !== 'not_probed' && !cdpReport.reachable) {
    recommendations.push(`Start or check dedicated browser debug port at ${configuredEndpoint} before running browser commands.`);
  }
  if (!sitesReport.ok) {
    recommendations.push('Run "node cli/agent.cjs site doctor --strict" to inspect and fix site adapter contract issues.');
  }
  if (hygiene.staleLockCount > 0 && !(options.pruneStale && !policy.readOnly)) {
    recommendations.push(`Found ${hygiene.staleLockCount} stale lock(s); run "node cli/agent.cjs --write doctor --deep --prune-stale" to clean dead leases.`);
  }

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  const status = hasFail ? 'unhealthy' : (hasWarn ? 'degraded' : 'healthy');

  return {
    ok: !hasFail,
    status,
    deep,
    checkedAt: new Date().toISOString(),
    node: process.versions.node,
    projectVersion: require('../../package.json').version,
    config: options.configInfo,
    policy: { mode: policy.mode, readOnly: policy.readOnly },
    desktop: desktopReport,
    browser,
    cdp: cdpReport,
    sites: sitesReport,
    hygiene,
    checks,
    recommendations,
  };
}

module.exports = {
  doctor,
  inspectHygiene,
  defaultProbeCdp,
};
