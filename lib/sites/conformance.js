'use strict';

/**
 * Site Adapter Conformance & Contract Harness + `site doctor` diagnostics.
 *
 * Verifies that built-in and user-authored site adapters satisfy agent-pilot's
 * schema, read-only default, SSRF/credential safety, envelope, and rate-limit
 * contracts — completely offline without hitting real external websites.
 */

const fs = require('node:fs');
const { SCHEMA_VERSION, ERROR_CODES, siteFail } = require('./errors');
const { loadRegistry, validateAdapterDefinition } = require('./registry');
const { runAdapterCommand } = require('./runner');

const CANONICAL_ITEM_KEYS = Object.freeze(['title', 'url', 'author', 'published_at', 'text', 'raw']);

const SECRET_LITERAL_PATTERNS = Object.freeze([
  { id: 'hardcoded-bearer', re: /['"`]Bearer\s+[A-Za-z0-9._-]{16,}['"`]/i, message: 'Hardcoded Bearer token literal detected in adapter source' },
  { id: 'hardcoded-cookie', re: /['"`](?:Cookie|Set-Cookie)\s*:\s*[^'"`]{12,}['"`]/i, message: 'Hardcoded Cookie header literal detected in adapter source' },
  { id: 'hardcoded-ghp', re: /\b(?:ghp|gho|github_pat)_[A-Za-z0-9_]{20,}\b/, message: 'Hardcoded GitHub token pattern detected in adapter source' },
  { id: 'embedded-url-creds', re: /https?:\/\/[^/\s:@'"]{2,}:[^/\s@'"]{4,}@/i, message: 'Embedded user:pass credentials inside URL literal' },
]);

const PRIVATE_HOST_LITERAL_RE = /https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+)\b/i;
const DANGEROUS_EXEC_RE = /\b(?:child_process|new\s+Function\s*\(|(?<![.\w])eval\s*\()/;

function scanAdapterSourceSafety(sourceText, adapter) {
  const errors = [];
  const warnings = [];
  const text = String(sourceText || '');
  if (!text) return { errors, warnings };

  for (const rule of SECRET_LITERAL_PATTERNS) {
    if (rule.re.test(text)) {
      errors.push(`[${rule.id}] ${rule.message}`);
    }
  }

  if (adapter.strategy === 'public' && PRIVATE_HOST_LITERAL_RE.test(text)) {
    errors.push('[private-host-literal] Public adapter references a loopback/RFC1918/link-local literal URL');
  }

  if (DANGEROUS_EXEC_RE.test(text)) {
    warnings.push('[dynamic-exec] Adapter source references child_process/eval/Function; prefer ctx.http or ctx.browser');
  }

  return { errors, warnings };
}

function auditAdapterContract(adapter, options = {}) {
  const errors = [];
  const warnings = [];
  const checks = [];

  if (!adapter || typeof adapter !== 'object') {
    return {
      site: null,
      ok: false,
      strictOk: false,
      checks: [{ id: 'schema', status: 'fail', detail: 'Adapter must be an object' }],
      errors: ['Adapter must be an object'],
      warnings: [],
    };
  }

  // 1. Structural schema conformance
  const schemaErrors = Array.isArray(adapter.errors)
    ? [...adapter.errors]
    : validateAdapterDefinition(adapter);
  if (schemaErrors.length > 0) {
    errors.push(...schemaErrors.map((e) => `[schema] ${e}`));
    checks.push({ id: 'schema', status: 'fail', detail: schemaErrors.join('; ') });
  } else {
    checks.push({ id: 'schema', status: 'pass', detail: `${adapter.commands.length} valid command(s)` });
  }

  // 2. Metadata completeness
  if (!String(adapter.title || '').trim() || !String(adapter.description || '').trim()) {
    warnings.push('[metadata] Adapter should declare non-empty title and description');
    checks.push({ id: 'metadata', status: 'warn', detail: 'Missing title or description' });
  } else {
    checks.push({ id: 'metadata', status: 'pass', detail: 'title and description declared' });
  }

  // 3. URL auto-routing symmetry
  const hasCanHandle = typeof adapter.canHandle === 'function';
  const hasHandleUrl = typeof adapter.handleUrl === 'function';
  if (hasCanHandle !== hasHandleUrl) {
    errors.push('[routing-symmetry] Adapter defines only one of canHandle/handleUrl; both are required for URL routing');
    checks.push({ id: 'routing-symmetry', status: 'fail', detail: 'canHandle/handleUrl mismatch' });
  } else {
    checks.push({
      id: 'routing-symmetry',
      status: 'pass',
      detail: hasCanHandle ? 'canHandle + handleUrl paired' : 'command-only adapter',
    });
  }

  // 4. Read-only default & auth declaration contract
  const cmds = Array.isArray(adapter.commands) ? adapter.commands : [];
  const writeCmds = cmds.filter((c) => c.access === 'write');
  const readOnlyDefault = writeCmds.length === 0;
  if (!readOnlyDefault) {
    warnings.push(`[read-only] Adapter declares ${writeCmds.length} write command(s): ${writeCmds.map((c) => c.name).join(', ')} (guarded by --write)`);
  }
  const hasCookieCmd = adapter.strategy === 'cookie' || cmds.some((c) => c.strategy === 'cookie');
  if (hasCookieCmd && !adapter.requiresAuth) {
    warnings.push('[auth-meta] Cookie-strategy adapter should declare requiresAuth: true');
  }
  checks.push({
    id: 'read-only-policy',
    status: readOnlyDefault ? 'pass' : 'warn',
    detail: readOnlyDefault ? '100% read-only commands' : `${writeCmds.length} write command(s) declared`,
  });

  // 5. Command ergonomics (descriptions + columns)
  const missingDesc = cmds.filter((c) => !String(c.description || '').trim()).map((c) => c.name);
  if (missingDesc.length > 0) {
    warnings.push(`[command-docs] Command(s) missing description: ${missingDesc.join(', ')}`);
  }

  // 6. Static source safety scan
  let sourceText = options.sourceText;
  if (sourceText === undefined && adapter.sourcePath && fs.existsSync(adapter.sourcePath)) {
    try {
      sourceText = fs.readFileSync(adapter.sourcePath, 'utf8');
    } catch {
      sourceText = '';
    }
  }
  if (sourceText) {
    const scan = scanAdapterSourceSafety(sourceText, adapter);
    errors.push(...scan.errors);
    warnings.push(...scan.warnings);
    checks.push({
      id: 'source-safety',
      status: scan.errors.length ? 'fail' : (scan.warnings.length ? 'warn' : 'pass'),
      detail: scan.errors.length ? scan.errors.join('; ') : (scan.warnings.length ? scan.warnings.join('; ') : 'no credential/SSRF/exec smells'),
    });
  }

  const ok = errors.length === 0;
  const strictOk = ok && warnings.length === 0;
  return {
    site: adapter.site || null,
    origin: adapter.origin || 'inline',
    strategy: adapter.strategy || 'public',
    commandCount: cmds.length,
    readOnlyDefault,
    requiresAuth: Boolean(adapter.requiresAuth),
    ok,
    strictOk,
    checks,
    errors,
    warnings,
  };
}

function validateEnvelopeShape(envelope) {
  const issues = [];
  if (!envelope || typeof envelope !== 'object') return ['Envelope is not an object'];
  if (envelope.schema_version !== SCHEMA_VERSION) {
    issues.push(`Expected schema_version=${SCHEMA_VERSION}, got ${envelope.schema_version}`);
  }
  if (typeof envelope.ok !== 'boolean') issues.push('Envelope.ok must be boolean');
  if (!Array.isArray(envelope.items)) issues.push('Envelope.items must be an array');
  if (!envelope.meta || typeof envelope.meta.elapsed_ms !== 'number') {
    issues.push('Envelope.meta.elapsed_ms must be numeric');
  }
  if (envelope.ok) {
    if (envelope.error !== null) issues.push('Successful envelope must have error=null');
    for (let i = 0; i < (envelope.items || []).length; i++) {
      const item = envelope.items[i];
      if (!item || typeof item !== 'object') {
        issues.push(`Item[${i}] must be an object`);
        continue;
      }
      for (const k of CANONICAL_ITEM_KEYS) {
        if (!Object.hasOwn(item, k)) {
          issues.push(`Item[${i}] missing canonical key "${k}"`);
        }
      }
    }
  } else {
    if (!envelope.error || typeof envelope.error.code !== 'string') {
      issues.push('Failed envelope must include structured error.code');
    }
    if (!envelope.error?.disposition || typeof envelope.error.disposition.retry !== 'string') {
      issues.push('Failed envelope must include error.disposition.retry');
    }
  }
  return issues;
}

async function verifyAdapterRuntimeContract(siteName, options = {}) {
  const commandName = options.command;
  const cmdArgs = options.args || {};
  const probes = [];
  const errors = [];

  // Probe 1: Happy-path envelope & canonical item schema (when fetchImpl/browser fixture supplied)
  if (options.fetchImpl || options.browser) {
    const env = await runAdapterCommand(siteName, commandName, cmdArgs, {
      sitesDir: options.sitesDir,
      includeUserDir: options.includeUserDir,
      fetchImpl: options.fetchImpl,
      browser: options.browser,
      readOnly: options.readOnly !== false,
      timeoutMs: options.timeoutMs || 5000,
    });
    const shapeIssues = validateEnvelopeShape(env);
    if (!env.ok) {
      errors.push(`[happy-path] Expected ok=true, got ${env.error?.code}: ${env.error?.message}`);
    }
    if (shapeIssues.length > 0) {
      errors.push(...shapeIssues.map((s) => `[envelope] ${s}`));
    }
    probes.push({
      id: 'happy-path-envelope',
      ok: env.ok && shapeIssues.length === 0,
      itemCount: Array.isArray(env.items) ? env.items.length : 0,
      backend: env.backend,
    });
  }

  // Probe 2: HTTP 429 + Retry-After contract (for public HTTP adapters)
  if (options.probeRateLimit !== false && options.strategy !== 'cookie') {
    const retryAfterSec = 17;
    const env429 = await runAdapterCommand(siteName, commandName, cmdArgs, {
      sitesDir: options.sitesDir,
      includeUserDir: options.includeUserDir,
      timeoutMs: options.timeoutMs || 5000,
      fetchImpl: async () => ({
        status: 429,
        headers: {
          get: (k) => (String(k).toLowerCase() === 'retry-after' ? String(retryAfterSec) : null),
        },
        text: async () => 'Too Many Requests',
      }),
    });
    const rateOk = (
      env429.ok === false
      && env429.error?.code === ERROR_CODES.RATE_LIMITED
      && env429.error?.disposition?.retry === 'unsafe'
    );
    if (!rateOk) {
      errors.push(`[rate-limit] Expected RATE_LIMITED with disposition.retry=unsafe on HTTP 429 (got ok=${env429.ok}, code=${env429.error?.code})`);
    }
    probes.push({
      id: 'rate-limit-429',
      ok: rateOk,
      code: env429.error?.code || null,
      retryAfterSeconds: env429.error?.retryAfterSeconds ?? null,
    });
  }

  // Probe 3: SSRF loopback guard when adapter accepts a `url` argument
  if (options.probeSsrf && Object.hasOwn(cmdArgs, 'url')) {
    const envSsrf = await runAdapterCommand(siteName, commandName, { ...cmdArgs, url: 'http://127.0.0.1:9222/json/list' }, {
      sitesDir: options.sitesDir,
      includeUserDir: options.includeUserDir,
      timeoutMs: options.timeoutMs || 5000,
      fetchImpl: async () => {
        throw new Error('fetchImpl should never be invoked for loopback URL');
      },
    });
    const ssrfOk = envSsrf.ok === false && envSsrf.error?.code === ERROR_CODES.SSRF_BLOCKED && envSsrf.error?.disposition?.retry === 'unsafe';
    if (!ssrfOk) {
      errors.push(`[ssrf-guard] Expected SSRF_BLOCKED on loopback URL (got ok=${envSsrf.ok}, code=${envSsrf.error?.code})`);
    }
    probes.push({ id: 'ssrf-loopback-guard', ok: ssrfOk, code: envSsrf.error?.code || null });
  }

  // Probe 4: Read-only write enforcement (if testing a write command)
  if (options.probeReadOnlyWrite) {
    const envRo = await runAdapterCommand(siteName, options.probeReadOnlyWrite, {}, {
      sitesDir: options.sitesDir,
      includeUserDir: options.includeUserDir,
      readOnly: true,
    });
    const roOk = envRo.ok === false && envRo.error?.code === ERROR_CODES.READ_ONLY_BLOCKED;
    if (!roOk) {
      errors.push(`[read-only-gate] Expected READ_ONLY_BLOCKED on write command "${options.probeReadOnlyWrite}"`);
    }
    probes.push({ id: 'read-only-write-gate', ok: roOk, code: envRo.error?.code || null });
  }

  return {
    site: siteName,
    command: commandName,
    ok: errors.length === 0,
    probes,
    errors,
  };
}

function runConformanceSuite(options = {}) {
  const reg = loadRegistry(options);
  const target = options.site ? String(options.site).trim().toLowerCase() : '';
  const strict = Boolean(options.strict);
  const selected = [...reg.adapters.values()]
    .filter((a) => !target || a.site.toLowerCase() === target)
    .sort((a, b) => a.site.localeCompare(b.site));

  if (target && selected.length === 0) {
    throw siteFail(ERROR_CODES.ADAPTER_NOT_FOUND, `Site adapter "${options.site}" not found`);
  }

  const adapters = selected.map((a) => auditAdapterContract(a));
  const passed = adapters.filter((r) => (strict ? r.strictOk : r.ok)).length;
  const warningCount = adapters.reduce((acc, r) => acc + r.warnings.length, 0);
  const errorCount = adapters.reduce((acc, r) => acc + r.errors.length, 0) + reg.loadErrors.length;

  return {
    ok: errorCount === 0 && (!strict || warningCount === 0),
    strict,
    summary: {
      total: adapters.length,
      passed,
      failed: adapters.length - passed,
      builtinCount: adapters.filter((r) => r.origin === 'builtin').length,
      userCount: adapters.filter((r) => r.origin === 'user' || r.origin === 'override').length,
      warningCount,
      errorCount,
    },
    adapters,
    ...(reg.loadErrors.length ? { loadErrors: reg.loadErrors } : {}),
  };
}

function doctorSites(options = {}) {
  const reg = loadRegistry(options);
  const suite = runConformanceSuite(options);
  const nodeMajor = Number(String(process.versions.node || '0').split('.')[0]) || 0;
  const env = options.env || process.env;
  const userDirExists = Boolean(reg.userDir && fs.existsSync(reg.userDir));

  const runtime = {
    nodeVersion: process.versions.node,
    nodeSupported: nodeMajor >= 22,
    fetchAvailable: typeof globalThis.fetch === 'function',
    builtinDir: reg.builtinDir,
    userDir: reg.userDir,
    userDirExists,
    githubTokenConfigured: Boolean((env.GH_TOKEN || env.GITHUB_TOKEN || '').trim()),
  };

  const securityInvariants = {
    ssrfGuardEnabled: true,
    readOnlyDefault: true,
    credentialScrubbingEnabled: true,
    antiBotBypass: false,
  };

  const recommendations = [];
  if (!runtime.nodeSupported) {
    recommendations.push('Upgrade Node.js to >= 22 for built-in fetch and WebSocket stability.');
  }
  if (!runtime.githubTokenConfigured) {
    recommendations.push('Optional: set GH_TOKEN or GITHUB_TOKEN env var to raise GitHub API rate limits (never hardcode tokens in adapters).');
  }
  if (suite.summary.failed > 0) {
    recommendations.push('Fix failing adapter contract errors reported under conformance.adapters before running in production.');
  }

  return {
    ok: suite.ok && runtime.nodeSupported && runtime.fetchAvailable,
    runtime,
    securityInvariants,
    conformance: suite,
    recommendations,
  };
}

module.exports = {
  CANONICAL_ITEM_KEYS,
  scanAdapterSourceSafety,
  auditAdapterContract,
  validateEnvelopeShape,
  verifyAdapterRuntimeContract,
  runConformanceSuite,
  doctorSites,
};
