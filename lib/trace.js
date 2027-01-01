'use strict';

/**
 * Structured Execution Trace Recorder & Zero-CDN HTML Replay Inspector (`lib/trace.js`).
 *
 * - Appends schema-versioned JSONL execution events (`--trace-out <file.jsonl>`).
 * - Deeply redacts cookies, tokens, Bearer/Basic headers, passwords, API keys,
 *   URL credentials, and sensitive CLI inputs before anything hits disk or HTML.
 * - Captures timestamps, target tab/window/site, latency, HTTP/CDP status,
 *   human preemption events (`user_preempted`), and retry dispositions.
 * - Compiles any trace JSONL into a standalone zero-CDN interactive HTML timeline.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TRACE_SCHEMA_VERSION = 'agent-pilot.trace/v1';
const REDACTED = '[REDACTED]';
const DEFAULT_MAX_STRING_LEN = 512;
const DEFAULT_MAX_DEPTH = 8;

const SENSITIVE_KEY_RE = /(?:^|[_-])(cookie|cookies|set-cookie|token|access_token|refresh_token|id_token|auth|authorization|password|passwd|pwd|secret|client_secret|apikey|api_key|access_key|private_key|session|session_id|sessionid|credential|credentials|bearer|signature|sig|x-api-key|x-auth-token|stdin|envvalue)$/i;

const SENSITIVE_QUERY_PARAM_RE = /([?&])(token|access_token|refresh_token|api_key|apikey|key|password|passwd|pwd|secret|auth|authorization|session|session_id|sig|signature|cookie)=([^&#\s]+)/gi;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const URL_CRED_RE = /(https?:\/\/)([^/\s:@'"]{1,128}):([^/\s@'"]{1,256})@/gi;
const KNOWN_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b|\b(?:sk|rk|pk)-(?:live|test|proj)?[A-Za-z0-9_-]{16,}\b|\bxox[baprs]-[A-Za-z0-9-]{12,}\b|\bAIza[0-9A-Za-z_-]{20,}\b/g;
const HEADER_SECRET_RE = /\b(Cookie|Set-Cookie|Authorization|X-Api-Key|X-Auth-Token)\s*:\s*([^\r\n;]{4,}(?:;[^\r\n]*)?)/gi;

const SENSITIVE_CLI_VALUE_FLAGS = new Set([
  '--token', '--password', '--passwd', '--pwd', '--secret', '--cookie',
  '--authorization', '--api-key', '--apikey', '--bearer', '--credential',
]);

function redactString(input, options = {}) {
  const maxLen = Math.max(32, Number(options.maxStringLength) || DEFAULT_MAX_STRING_LEN);
  let text = String(input);
  text = text.replace(URL_CRED_RE, `$1${REDACTED}@`);
  text = text.replace(BEARER_RE, `$1 ${REDACTED}`);
  text = text.replace(KNOWN_TOKEN_RE, REDACTED);
  text = text.replace(SENSITIVE_QUERY_PARAM_RE, `$1$2=${REDACTED}`);
  text = text.replace(HEADER_SECRET_RE, `$1: ${REDACTED}`);
  if (text.length > maxLen) {
    text = `${text.slice(0, maxLen)}…[truncated ${text.length - maxLen} chars]`;
  }
  return text;
}

function redactValue(value, options = {}, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'boolean' || t === 'number') return Number.isFinite(value) || t === 'boolean' ? value : null;
  if (t === 'string') return redactString(value, options);
  if (t === 'bigint') return String(value);
  if (t === 'function' || t === 'symbol') return `[${t}]`;

  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : DEFAULT_MAX_DEPTH;
  if (depth >= maxDepth) return '[MaxDepth]';

  if (Buffer.isBuffer(value)) return `[Buffer ${value.byteLength} bytes]`;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof RegExp) return String(value);

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    const maxItems = Math.max(1, Number(options.maxArrayItems) || 50);
    const out = value.slice(0, maxItems).map((item) => redactValue(item, options, depth + 1, seen));
    if (value.length > maxItems) out.push(`…[${value.length - maxItems} more items]`);
    return out;
  }

  const out = {};
  const entries = Object.entries(value);
  const maxKeys = Math.max(1, Number(options.maxObjectKeys) || 60);
  for (let i = 0; i < Math.min(entries.length, maxKeys); i++) {
    const [k, v] = entries[i];
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = REDACTED;
    } else {
      out[k] = redactValue(v, options, depth + 1, seen);
    }
  }
  if (entries.length > maxKeys) {
    out._truncatedKeys = entries.length - maxKeys;
  }
  return out;
}

function redactArgv(argv) {
  if (!Array.isArray(argv)) return [];
  const out = [];
  let pendingSecretValue = false;
  let positionalAfterInputCmd = 0;
  let inSensitivePositionalCmd = false;

  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i]);
    if (pendingSecretValue) {
      out.push(REDACTED);
      pendingSecretValue = false;
      continue;
    }
    const eqIdx = raw.indexOf('=');
    if (raw.startsWith('--') && eqIdx !== -1) {
      const flagName = raw.slice(0, eqIdx).toLowerCase();
      if (SENSITIVE_CLI_VALUE_FLAGS.has(flagName) || SENSITIVE_KEY_RE.test(flagName.slice(2))) {
        out.push(`${raw.slice(0, eqIdx)}=${REDACTED}`);
        continue;
      }
      out.push(`${raw.slice(0, eqIdx)}=${redactString(raw.slice(eqIdx + 1))}`);
      continue;
    }
    const low = raw.toLowerCase();
    if (SENSITIVE_CLI_VALUE_FLAGS.has(low) || (low.startsWith('--') && SENSITIVE_KEY_RE.test(low.slice(2)))) {
      out.push(raw);
      pendingSecretValue = true;
      continue;
    }
    if (low === '--args-json') {
      out.push(raw);
      const next = argv[i + 1];
      if (next !== undefined) {
        i += 1;
        try {
          out.push(JSON.stringify(redactValue(JSON.parse(next))));
        } catch {
          out.push(REDACTED);
        }
      }
      continue;
    }
    if (['fill', 'type', 'set-value', 'clipboard-set'].includes(low)) {
      inSensitivePositionalCmd = true;
      positionalAfterInputCmd = 0;
      out.push(raw);
      continue;
    }
    if (inSensitivePositionalCmd && !raw.startsWith('--')) {
      positionalAfterInputCmd += 1;
      // 1st positional is selector/ref, 2nd positional is text payload
      out.push(positionalAfterInputCmd >= 2 ? REDACTED : redactString(raw));
      continue;
    }
    out.push(redactString(raw));
  }
  return out;
}

function detectPreemption(result, error) {
  const candidates = [];
  if (result && typeof result === 'object') {
    if (result.preempted === true) candidates.push({ reason: result.reason || 'user_preempted', trigger: result.trigger || null, detail: result.detail || null });
    if (result.stopped && typeof result.stopped === 'object') candidates.push(result.stopped);
  }
  if (error && typeof error === 'object') {
    const code = String(error.code || '');
    if (['USER_PREEMPTED', 'HUMAN_PREEMPTED', 'PREEMPTED', 'ABORTED'].includes(code)) {
      candidates.push({ reason: code.toLowerCase(), trigger: error.trigger || null, detail: error.safeMessage || error.message || null });
    }
    if (error.details && typeof error.details === 'object') {
      if (error.details.stopped && typeof error.details.stopped === 'object') {
        candidates.push(error.details.stopped);
      }
      if (Array.isArray(error.details.results)) {
        for (const r of error.details.results) {
          if (r?.error?.code === 'USER_PREEMPTED' || r?.stopped?.reason === 'user_preempted') {
            candidates.push(r.stopped || { reason: 'user_preempted', detail: r?.error?.message || null });
          }
        }
      }
    }
  }
  for (const c of candidates) {
    const reason = String(c?.reason || '');
    if (
      reason === 'user_preempted'
      || reason === 'aborted'
      || reason.includes('preempt')
      || reason.includes('human')
    ) {
      return {
        preempted: true,
        preemption: {
          reason: reason || 'user_preempted',
          ...(c.trigger ? { trigger: String(c.trigger) } : {}),
          ...(c.detail ? { detail: redactString(c.detail, { maxStringLength: 200 }) } : {}),
          ...(Number.isInteger(c.index) ? { stepIndex: c.index } : {}),
        },
      };
    }
  }
  return { preempted: false, preemption: null };
}

function inferChannel(command) {
  const first = String(command || '').trim().split(/\s+/)[0].toLowerCase();
  if (['browser', 'desktop', 'site', 'doctor', 'route', 'mcp', 'trace-report'].includes(first)) return first;
  if (first === 'run' || first === 'workflow' || first === 'step') return 'workflow';
  return 'cli';
}

function extractTraceMeta({ command, args, result, error, explicitTarget, explicitHttpStatus, explicitCdpStatus }) {
  const target = {};
  const mergeTarget = (src) => {
    if (!src || typeof src !== 'object') return;
    if (src.tabId && !target.tabId) target.tabId = String(src.tabId);
    if (src.targetId && !target.tabId) target.tabId = String(src.targetId);
    if (src.url && !target.url) target.url = redactString(src.url);
    if (src.title && !target.title) target.title = redactString(src.title, { maxStringLength: 180 });
    if (src.windowId && !target.windowId) target.windowId = String(src.windowId);
    if (src.app && !target.app) target.app = String(src.app);
    if (src.site && !target.site) target.site = String(src.site);
    if (src.port && !target.port) target.port = Number(src.port);
  };

  mergeTarget(explicitTarget);
  mergeTarget(result);
  if (result?.window && typeof result.window === 'object') {
    mergeTarget({ windowId: result.window.id, title: result.window.title, app: result.window.app });
  }
  if (error?.details && typeof error.details === 'object') mergeTarget(error.details);
  if (error?.envelope && typeof error.envelope === 'object') mergeTarget(error.envelope);

  let httpStatus = explicitHttpStatus ?? null;
  if (httpStatus === null) {
    const candidate = result?.meta?.status
      ?? result?.statusCode
      ?? result?.cdp?.httpStatus
      ?? error?.status
      ?? error?.envelope?.error?.status
      ?? error?.details?.error?.status;
    if (Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) httpStatus = candidate;
  }

  let cdpStatus = explicitCdpStatus ?? null;
  if (cdpStatus === null) {
    if (result?.cdp?.status) cdpStatus = String(result.cdp.status);
    else if (result?.browser?.configured === false) cdpStatus = 'unconfigured';
    else if (result?.port && result?.targetId) cdpStatus = 'connected';
    else if (error?.code && String(error.code).startsWith('CDP_')) cdpStatus = String(error.code);
    else if (error?.code === 'BROWSER_NOT_CONFIGURED') cdpStatus = 'unconfigured';
  }

  const summary = {};
  if (Array.isArray(result?.items)) summary.itemCount = result.items.length;
  if (Array.isArray(result?.tabs)) summary.tabCount = result.tabs.length;
  if (Array.isArray(result?.windows)) summary.windowCount = result.windows.length;
  if (Array.isArray(result?.steps)) summary.stepCount = result.steps.length;
  if (result?.diff && typeof result.diff === 'object') summary.diffChanged = Boolean(result.diff.changed);
  if (typeof result?.outPath === 'string') summary.outPath = result.outPath;
  if (typeof result?.afterShotPath === 'string') summary.afterShotPath = result.afterShotPath;
  if (typeof result?.status === 'string') summary.resultStatus = result.status;
  if (typeof result?.backend === 'string') summary.backend = result.backend;

  return {
    channel: inferChannel(command),
    target: Object.keys(target).length ? target : null,
    httpStatus,
    cdpStatus,
    summary: Object.keys(summary).length ? summary : null,
    args: Array.isArray(args) ? redactArgv(args) : (args ? redactValue(args) : null),
  };
}

function createTraceEvent(fields = {}) {
  const startedMs = Number.isFinite(fields.startedMs) ? fields.startedMs : Date.now();
  const endedMs = Number.isFinite(fields.endedMs) ? fields.endedMs : startedMs;
  const durationMs = Number.isFinite(fields.durationMs)
    ? Math.max(0, Math.round(fields.durationMs * 100) / 100)
    : Math.max(0, Math.round((endedMs - startedMs) * 100) / 100);

  const ok = Boolean(fields.ok);
  const preempted = Boolean(fields.preempted);
  let status = fields.status;
  if (!status) {
    if (preempted) status = 'preempted';
    else if (ok) status = 'ok';
    else status = 'error';
  }

  return {
    schemaVersion: TRACE_SCHEMA_VERSION,
    seq: Number.isInteger(fields.seq) ? fields.seq : 1,
    runId: String(fields.runId || crypto.randomUUID()),
    ts: fields.ts || new Date(startedMs).toISOString(),
    endedAt: fields.endedAt || new Date(endedMs).toISOString(),
    durationMs,
    channel: String(fields.channel || inferChannel(fields.command)),
    command: String(fields.command || 'unknown'),
    ok,
    status,
    target: fields.target ? redactValue(fields.target) : null,
    httpStatus: Number.isInteger(fields.httpStatus) ? fields.httpStatus : null,
    cdpStatus: fields.cdpStatus ? String(fields.cdpStatus) : null,
    preempted,
    preemption: fields.preemption ? redactValue(fields.preemption) : null,
    policy: fields.policy ? {
      mode: fields.policy.mode || 'cooperative',
      readOnly: Boolean(fields.policy.readOnly),
      ...(fields.policy.noActivate ? { noActivate: true } : {}),
    } : null,
    args: Array.isArray(fields.args) ? redactArgv(fields.args) : (fields.args ? redactValue(fields.args) : null),
    error: fields.error ? {
      code: String(fields.error.code || 'UNKNOWN'),
      message: redactString(fields.error.message || fields.error.safeMessage || 'Execution failed', { maxStringLength: 300 }),
      ...(fields.error.disposition ? { disposition: redactValue(fields.error.disposition) } : {}),
    } : null,
    summary: fields.summary ? redactValue(fields.summary) : null,
  };
}

function createTraceRecorder(options = {}) {
  const filePath = options.filePath ? path.resolve(options.filePath) : null;
  const runId = String(options.runId || crypto.randomUUID());
  const defaultMeta = options.defaultMeta || {};
  const events = [];
  let seq = 0;

  if (filePath) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  function record(fields = {}) {
    seq += 1;
    const ev = createTraceEvent({
      ...defaultMeta,
      ...fields,
      seq,
      runId,
    });
    events.push(ev);
    if (filePath) {
      fs.appendFileSync(filePath, `${JSON.stringify(ev)}\n`, 'utf8');
    }
    return ev;
  }

  async function wrap(meta, fn) {
    const startedMs = Date.now();
    const hrStart = process.hrtime.bigint();
    try {
      const result = await fn();
      const durationMs = Number(process.hrtime.bigint() - hrStart) / 1e6;
      const endedMs = Date.now();
      const pre = detectPreemption(result, null);
      const extracted = extractTraceMeta({
        command: meta.command,
        args: meta.args,
        result,
        error: null,
        explicitTarget: meta.target,
        explicitHttpStatus: meta.httpStatus,
        explicitCdpStatus: meta.cdpStatus,
      });
      const isUnverified = result?.status === 'unverified';
      record({
        startedMs,
        endedMs,
        durationMs,
        channel: meta.channel || extracted.channel,
        command: meta.command,
        ok: !isUnverified && !pre.preempted,
        status: pre.preempted ? 'preempted' : (isUnverified ? 'unverified' : 'ok'),
        target: extracted.target,
        httpStatus: extracted.httpStatus,
        cdpStatus: extracted.cdpStatus,
        preempted: pre.preempted,
        preemption: pre.preemption,
        policy: meta.policy,
        args: extracted.args,
        error: null,
        summary: extracted.summary,
      });
      return result;
    } catch (error) {
      const durationMs = Number(process.hrtime.bigint() - hrStart) / 1e6;
      const endedMs = Date.now();
      const pre = detectPreemption(error?.report, error);
      const extracted = extractTraceMeta({
        command: meta.command,
        args: meta.args,
        result: error?.report || error?.envelope,
        error,
        explicitTarget: meta.target,
        explicitHttpStatus: meta.httpStatus,
        explicitCdpStatus: meta.cdpStatus,
      });
      const isUnverified = error?.report?.status === 'unverified' || error?.code === 'STEP_UNVERIFIED';
      record({
        startedMs,
        endedMs,
        durationMs,
        channel: meta.channel || extracted.channel,
        command: meta.command,
        ok: false,
        status: pre.preempted ? 'preempted' : (isUnverified ? 'unverified' : 'error'),
        target: extracted.target,
        httpStatus: extracted.httpStatus,
        cdpStatus: extracted.cdpStatus,
        preempted: pre.preempted,
        preemption: pre.preemption,
        policy: meta.policy,
        args: extracted.args,
        error: {
          code: error?.code || 'AUTOMATION_FAILED',
          message: error?.safeMessage || error?.message || 'Execution failed',
          disposition: error?.disposition || { delivery: 'unknown', retry: 'unsafe' },
        },
        summary: extracted.summary,
      });
      throw error;
    }
  }

  return {
    runId,
    filePath,
    record,
    wrap,
    getEvents: () => [...events],
    getSummary: () => summarizeTrace(events),
  };
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return 0;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return Math.round(sortedNums[idx] * 100) / 100;
}

function summarizeTrace(events = []) {
  const list = Array.isArray(events) ? events : [];
  const durations = list.map((e) => Number(e.durationMs) || 0).sort((a, b) => a - b);
  const totalDurationMs = Math.round(durations.reduce((a, b) => a + b, 0) * 100) / 100;
  const channels = {};
  const errorCodes = {};
  const runIds = new Set();
  let okCount = 0;
  let errorCount = 0;
  let preemptedCount = 0;
  let unverifiedCount = 0;

  for (const e of list) {
    if (e.runId) runIds.add(e.runId);
    const ch = e.channel || 'cli';
    channels[ch] = (channels[ch] || 0) + 1;
    if (e.preempted || e.status === 'preempted') preemptedCount += 1;
    else if (e.status === 'unverified') unverifiedCount += 1;
    else if (e.ok) okCount += 1;
    else errorCount += 1;
    if (e.error?.code) {
      errorCodes[e.error.code] = (errorCodes[e.error.code] || 0) + 1;
    }
  }

  const total = list.length;
  return {
    schemaVersion: TRACE_SCHEMA_VERSION,
    runIds: [...runIds],
    total,
    okCount,
    errorCount,
    preemptedCount,
    unverifiedCount,
    successRate: total ? Math.round((okCount / total) * 1000) / 10 : 100,
    totalDurationMs,
    avgDurationMs: total ? Math.round((totalDurationMs / total) * 100) / 100 : 0,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    maxDurationMs: durations.length ? Math.round(durations[durations.length - 1] * 100) / 100 : 0,
    firstTs: list[0]?.ts || null,
    lastTs: list[list.length - 1]?.endedAt || list[list.length - 1]?.ts || null,
    channels,
    errorCodes,
  };
}

function parseTraceJsonl(sourceOrPath, options = {}) {
  const isRaw = options.raw === true
    || (typeof sourceOrPath === 'string' && sourceOrPath.includes('\n'))
    || (typeof sourceOrPath === 'string' && sourceOrPath.trim().startsWith('{'));
  const rawText = isRaw
    ? String(sourceOrPath)
    : fs.readFileSync(path.resolve(String(sourceOrPath)), 'utf8');

  const events = [];
  const invalidLines = [];
  const lines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        invalidLines.push({ line: i + 1, reason: 'JSON record must be an object' });
        continue;
      }
      events.push(createTraceEvent({ ...parsed, seq: parsed.seq ?? events.length + 1 }));
    } catch (err) {
      invalidLines.push({ line: i + 1, reason: err?.message || 'Invalid JSON' });
    }
  }
  return {
    events,
    invalidLines,
    summary: summarizeTrace(events),
  };
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderTraceReportHtml(events, options = {}) {
  const sanitizedEvents = (Array.isArray(events) ? events : []).map((e, idx) => createTraceEvent({
    ...e,
    seq: Number.isInteger(e?.seq) ? e.seq : idx + 1,
  }));
  const summary = summarizeTrace(sanitizedEvents);
  const title = String(options.title || 'agent-pilot Execution Trace & Replay Inspector');
  const generatedAt = new Date().toISOString();

  // Compute timeline offsets relative to earliest timestamp (or sequential fallback)
  const parsedStarts = sanitizedEvents.map((e) => Date.parse(e.ts));
  const validStarts = parsedStarts.filter(Number.isFinite);
  const originMs = validStarts.length ? Math.min(...validStarts) : 0;
  let runningOffset = 0;
  const enriched = sanitizedEvents.map((e, idx) => {
    const startMs = Number.isFinite(parsedStarts[idx]) ? Math.max(0, parsedStarts[idx] - originMs) : runningOffset;
    const dur = Math.max(0, Number(e.durationMs) || 0);
    runningOffset = Math.max(runningOffset, startMs + dur);
    return { ...e, offsetMs: Math.round(startMs * 100) / 100 };
  });
  const spanMs = Math.max(1, runningOffset, summary.totalDurationMs);

  const payload = {
    title,
    generatedAt,
    spanMs,
    summary,
    events: enriched,
  };

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #0a101f;
      --panel: #11192e;
      --panel-alt: #172340;
      --border: #25345a;
      --text: #e6edf8;
      --muted: #98abc9;
      --accent: #38bdf8;
      --ok: #34d399;
      --err: #fb7185;
      --warn: #fbbf24;
      --violet: #a78bfa;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: radial-gradient(circle at 12% 0%, #162447 0%, var(--bg) 52%);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
    }
    .wrap { max-width: 1240px; margin: 0 auto; padding: 28px 20px 64px; }
    .header {
      background: linear-gradient(135deg, rgba(23,35,64,0.95), rgba(13,20,38,0.95));
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px 26px;
      margin-bottom: 18px;
    }
    .header-top { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 12px; align-items: center; }
    h1 { margin: 0; font-size: clamp(20px, 2.8vw, 28px); letter-spacing: -0.02em; }
    .meta-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; font-family: var(--mono); font-size: 12px; color: var(--muted); }
    .pill {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 3px 10px; border-radius: 999px; font-family: var(--mono); font-size: 12px;
      border: 1px solid var(--border); background: rgba(56,189,248,0.1); color: var(--accent);
    }
    .pill.ok { color: var(--ok); border-color: rgba(52,211,153,0.35); background: rgba(52,211,153,0.12); }
    .pill.error { color: var(--err); border-color: rgba(251,113,133,0.38); background: rgba(251,113,133,0.12); }
    .pill.preempted, .pill.unverified { color: var(--warn); border-color: rgba(251,191,36,0.38); background: rgba(251,191,36,0.12); }

    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 18px; }
    .kpi { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
    .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .kpi-val { font-family: var(--mono); font-size: 22px; font-weight: 700; margin-top: 4px; }
    .kpi-val.ok { color: var(--ok); }
    .kpi-val.err { color: var(--err); }
    .kpi-val.warn { color: var(--warn); }

    .toolbar {
      display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between;
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
      padding: 12px 14px; margin-bottom: 16px;
    }
    .search {
      flex: 1 1 260px; min-width: 200px;
      background: #080d1a; color: var(--text); border: 1px solid var(--border);
      border-radius: 8px; padding: 8px 12px; font-family: var(--mono); font-size: 13px;
    }
    .chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip {
      cursor: pointer; padding: 5px 10px; border-radius: 8px; border: 1px solid var(--border);
      background: var(--panel-alt); color: var(--muted); font-family: var(--mono); font-size: 12px;
    }
    .chip.active { color: var(--accent); border-color: var(--accent); background: rgba(56,189,248,0.16); }

    .layout { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(300px, 1fr); gap: 16px; align-items: start; }
    @media (max-width: 960px) { .layout { grid-template-columns: 1fr; } }

    .panel {
      background: var(--panel); border: 1px solid var(--border); border-radius: 14px; overflow: hidden;
    }
    .panel-head {
      padding: 12px 16px; background: var(--panel-alt); border-bottom: 1px solid var(--border);
      display: flex; justify-content: space-between; align-items: center; font-size: 13px; font-weight: 600;
    }
    .timeline-list { max-height: 680px; overflow-y: auto; }
    .row {
      display: grid; grid-template-columns: 44px minmax(150px, 1.1fr) minmax(130px, 1fr) 78px;
      gap: 10px; align-items: center; padding: 10px 14px;
      border-bottom: 1px solid rgba(37,52,90,0.65); cursor: pointer;
    }
    .row:hover { background: rgba(56,189,248,0.06); }
    .row.selected { background: rgba(56,189,248,0.14); border-left: 3px solid var(--accent); padding-left: 11px; }
    .seq { font-family: var(--mono); font-size: 12px; color: var(--muted); }
    .cmd-title { font-family: var(--mono); font-size: 12.5px; color: var(--text); word-break: break-word; }
    .cmd-sub { font-size: 11.5px; color: var(--muted); margin-top: 2px; display: flex; flex-wrap: wrap; gap: 6px; }
    .bar-track {
      position: relative; height: 14px; background: #080d1a; border-radius: 6px;
      border: 1px solid rgba(37,52,90,0.8); overflow: hidden;
    }
    .bar-fill { position: absolute; top: 1px; bottom: 1px; border-radius: 4px; min-width: 4px; }
    .bar-fill.ok { background: linear-gradient(90deg, #10b981, #34d399); }
    .bar-fill.error { background: linear-gradient(90deg, #e11d48, #fb7185); }
    .bar-fill.preempted, .bar-fill.unverified { background: linear-gradient(90deg, #d97706, #fbbf24); }
    .lat { font-family: var(--mono); font-size: 12px; text-align: right; color: var(--text); }

    .detail-body { padding: 16px; }
    .kv-grid { display: grid; grid-template-columns: 110px 1fr; gap: 6px 10px; font-size: 12.5px; margin-bottom: 14px; }
    .kv-k { color: var(--muted); font-family: var(--mono); }
    .kv-v { color: var(--text); font-family: var(--mono); word-break: break-word; }
    pre {
      margin: 8px 0 14px; padding: 12px; background: #080d1a; border: 1px solid var(--border);
      border-radius: 10px; overflow-x: auto; font-family: var(--mono); font-size: 12px; color: #dbeafe;
      max-height: 260px;
    }
    .section-label { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin-top: 10px; }
    .btn {
      cursor: pointer; font-family: var(--mono); font-size: 11.5px; padding: 5px 10px;
      border-radius: 7px; border: 1px solid var(--border); background: var(--panel); color: var(--accent);
    }
    .empty { padding: 32px; text-align: center; color: var(--muted); font-size: 13px; }
    footer { margin-top: 24px; color: var(--muted); font-size: 12px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="header">
      <div class="header-top">
        <h1>${escapeHtml(title)}</h1>
        <div>
          <span class="pill">Zero-CDN Replay Inspector</span>
          <span class="pill ${summary.errorCount === 0 && summary.preemptedCount === 0 ? 'ok' : (summary.preemptedCount > 0 ? 'preempted' : 'error')}">
            ${summary.errorCount === 0 && summary.preemptedCount === 0 ? 'ALL OK' : `${summary.errorCount} ERR / ${summary.preemptedCount} PREEMPT`}
          </span>
        </div>
      </div>
      <div class="meta-row">
        <span>Schema: ${escapeHtml(TRACE_SCHEMA_VERSION)}</span>
        <span>Generated: ${escapeHtml(generatedAt)}</span>
        <span>Runs: ${escapeHtml(summary.runIds.join(', ') || 'none')}</span>
        <span>Secrets: Auto-Redacted</span>
      </div>
    </header>

    <section class="kpis">
      <div class="kpi"><div class="kpi-label">Total Actions</div><div class="kpi-val">${summary.total}</div></div>
      <div class="kpi"><div class="kpi-label">Success Rate</div><div class="kpi-val ok">${summary.successRate}%</div></div>
      <div class="kpi"><div class="kpi-label">Errors</div><div class="kpi-val ${summary.errorCount ? 'err' : 'ok'}">${summary.errorCount}</div></div>
      <div class="kpi"><div class="kpi-label">Preemptions</div><div class="kpi-val ${summary.preemptedCount ? 'warn' : 'ok'}">${summary.preemptedCount}</div></div>
      <div class="kpi"><div class="kpi-label">Total Duration</div><div class="kpi-val">${summary.totalDurationMs} ms</div></div>
      <div class="kpi"><div class="kpi-label">P95 Latency</div><div class="kpi-val">${summary.p95Ms} ms</div></div>
    </section>

    <section class="toolbar">
      <input id="search-input" class="search" type="search" placeholder="Filter by command, target URL/window, error code..." />
      <div class="chips" id="status-chips">
        <button class="chip active" data-status="all">all</button>
        <button class="chip" data-status="ok">ok</button>
        <button class="chip" data-status="error">error</button>
        <button class="chip" data-status="preempted">preempted</button>
      </div>
      <div class="chips" id="channel-chips"></div>
    </section>

    <section class="layout">
      <div class="panel">
        <div class="panel-head">
          <span>Execution Waterfall Timeline</span>
          <span id="visible-count">${summary.total} / ${summary.total} events</span>
        </div>
        <div id="timeline-list" class="timeline-list"></div>
      </div>

      <div class="panel">
        <div class="panel-head">
          <span>Step Replay Inspector</span>
          <button id="copy-btn" class="btn" type="button">Copy JSON</button>
        </div>
        <div id="detail-body" class="detail-body">
          <div class="empty">Select an event on the timeline to inspect redacted arguments, target context, HTTP/CDP status, and error disposition.</div>
        </div>
      </div>
    </section>

    <footer>
      <span>agent-pilot · Structured JSONL Execution Trace Report (Zero-CDN Offline Artifact)</span>
      <span>Span: ${Math.round(spanMs)} ms · Auto-redacted cookies, tokens &amp; passwords</span>
    </footer>
  </div>

  <script id="trace-data" type="application/json">${safeJsonForScript(payload)}</script>
  <script>
    (function () {
      var data = JSON.parse(document.getElementById('trace-data').textContent || '{}');
      var events = Array.isArray(data.events) ? data.events : [];
      var spanMs = Math.max(1, Number(data.spanMs) || 1);
      var state = { status: 'all', channel: 'all', query: '', selectedSeq: events.length ? events[0].seq : null };

      var listEl = document.getElementById('timeline-list');
      var detailEl = document.getElementById('detail-body');
      var countEl = document.getElementById('visible-count');
      var searchEl = document.getElementById('search-input');
      var statusChips = document.getElementById('status-chips');
      var channelChips = document.getElementById('channel-chips');
      var copyBtn = document.getElementById('copy-btn');

      var channels = ['all'];
      events.forEach(function (e) {
        var ch = e.channel || 'cli';
        if (channels.indexOf(ch) === -1) channels.push(ch);
      });
      channels.forEach(function (ch) {
        var btn = document.createElement('button');
        btn.className = 'chip' + (ch === 'all' ? ' active' : '');
        btn.textContent = ch;
        btn.setAttribute('data-channel', ch);
        btn.addEventListener('click', function () {
          state.channel = ch;
          Array.prototype.forEach.call(channelChips.children, function (c) {
            c.classList.toggle('active', c.getAttribute('data-channel') === ch);
          });
          render();
        });
        channelChips.appendChild(btn);
      });

      Array.prototype.forEach.call(statusChips.children, function (btn) {
        btn.addEventListener('click', function () {
          state.status = btn.getAttribute('data-status');
          Array.prototype.forEach.call(statusChips.children, function (c) {
            c.classList.toggle('active', c.getAttribute('data-status') === state.status);
          });
          render();
        });
      });

      searchEl.addEventListener('input', function () {
        state.query = String(searchEl.value || '').trim().toLowerCase();
        render();
      });

      function targetBrief(ev) {
        var t = ev.target || {};
        return t.site || t.app || t.windowId || t.tabId || t.url || '';
      }

      function matches(ev) {
        if (state.status !== 'all' && ev.status !== state.status) return false;
        if (state.channel !== 'all' && (ev.channel || 'cli') !== state.channel) return false;
        if (state.query) {
          var hay = JSON.stringify([ev.command, ev.channel, ev.target, ev.error, ev.cdpStatus, ev.httpStatus, ev.preemption]).toLowerCase();
          if (hay.indexOf(state.query) === -1) return false;
        }
        return true;
      }

      function renderDetail(ev) {
        detailEl.textContent = '';
        if (!ev) {
          var empty = document.createElement('div');
          empty.className = 'empty';
          empty.textContent = 'No matching events selected.';
          detailEl.appendChild(empty);
          return;
        }
        var grid = document.createElement('div');
        grid.className = 'kv-grid';
        var rows = [
          ['Sequence', '#' + ev.seq + ' (' + ev.channel + ')'],
          ['Command', ev.command],
          ['Status', ev.status + (ev.preempted ? ' [HUMAN PREEMPTED]' : '')],
          ['Timestamp', ev.ts],
          ['Duration', ev.durationMs + ' ms (offset +' + (ev.offsetMs || 0) + ' ms)'],
          ['HTTP / CDP', (ev.httpStatus != null ? 'HTTP ' + ev.httpStatus : 'HTTP —') + ' · ' + (ev.cdpStatus || 'CDP —')],
          ['Policy', ev.policy ? (ev.policy.mode + ' · ' + (ev.policy.readOnly ? 'read-only' : 'writable')) : '—'],
        ];
        rows.forEach(function (pair) {
          var k = document.createElement('div');
          k.className = 'kv-k';
          k.textContent = pair[0];
          var v = document.createElement('div');
          v.className = 'kv-v';
          v.textContent = pair[1];
          grid.appendChild(k);
          grid.appendChild(v);
        });
        detailEl.appendChild(grid);

        function addJsonBlock(label, val) {
          if (val == null) return;
          var h = document.createElement('div');
          h.className = 'section-label';
          h.textContent = label;
          var pre = document.createElement('pre');
          pre.textContent = JSON.stringify(val, null, 2);
          detailEl.appendChild(h);
          detailEl.appendChild(pre);
        }

        addJsonBlock('Target Context', ev.target);
        addJsonBlock('Redacted Arguments', ev.args);
        addJsonBlock('Preemption Event', ev.preemption);
        addJsonBlock('Error & Disposition', ev.error);
        addJsonBlock('Summary Metrics', ev.summary);
      }

      copyBtn.addEventListener('click', function () {
        var current = events.find(function (e) { return e.seq === state.selectedSeq; });
        if (!current) return;
        var raw = JSON.stringify(current, null, 2);
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(raw).then(function () {
            copyBtn.textContent = 'Copied!';
            setTimeout(function () { copyBtn.textContent = 'Copy JSON'; }, 1200);
          }).catch(function () {});
        }
      });

      function render() {
        var visible = events.filter(matches);
        countEl.textContent = visible.length + ' / ' + events.length + ' events';
        listEl.textContent = '';
        if (!visible.length) {
          var empty = document.createElement('div');
          empty.className = 'empty';
          empty.textContent = 'No events match current filters.';
          listEl.appendChild(empty);
          renderDetail(null);
          return;
        }
        var selected = visible.find(function (e) { return e.seq === state.selectedSeq; }) || visible[0];
        state.selectedSeq = selected.seq;

        visible.forEach(function (ev) {
          var row = document.createElement('div');
          row.className = 'row' + (ev.seq === state.selectedSeq ? ' selected' : '');
          row.addEventListener('click', function () {
            state.selectedSeq = ev.seq;
            render();
          });

          var seqEl = document.createElement('div');
          seqEl.className = 'seq';
          seqEl.textContent = '#' + ev.seq;

          var cmdWrap = document.createElement('div');
          var titleEl = document.createElement('div');
          titleEl.className = 'cmd-title';
          titleEl.textContent = ev.command;
          var subEl = document.createElement('div');
          subEl.className = 'cmd-sub';
          var parts = [ev.channel || 'cli'];
          var tb = targetBrief(ev);
          if (tb) parts.push(tb);
          if (ev.httpStatus != null) parts.push('HTTP ' + ev.httpStatus);
          if (ev.cdpStatus) parts.push('CDP:' + ev.cdpStatus);
          if (ev.preempted) parts.push('PREEMPTED');
          if (ev.error && ev.error.code) parts.push(ev.error.code);
          subEl.textContent = parts.join(' · ');
          cmdWrap.appendChild(titleEl);
          cmdWrap.appendChild(subEl);

          var track = document.createElement('div');
          track.className = 'bar-track';
          var fill = document.createElement('div');
          fill.className = 'bar-fill ' + (ev.status || 'ok');
          var leftPct = Math.min(96, Math.max(0, ((ev.offsetMs || 0) / spanMs) * 100));
          var widthPct = Math.min(100 - leftPct, Math.max(2, ((Number(ev.durationMs) || 0) / spanMs) * 100));
          fill.style.left = leftPct.toFixed(2) + '%';
          fill.style.width = widthPct.toFixed(2) + '%';
          track.appendChild(fill);

          var lat = document.createElement('div');
          lat.className = 'lat';
          lat.textContent = (Number(ev.durationMs) || 0) + ' ms';

          row.appendChild(seqEl);
          row.appendChild(cmdWrap);
          row.appendChild(track);
          row.appendChild(lat);
          listEl.appendChild(row);
        });

        renderDetail(selected);
      }

      render();
    })();
  </script>
</body>
</html>
`;
}

function generateTraceReport(options = {}) {
  const tracePath = path.resolve(String(options.tracePath || ''));
  if (!options.tracePath || !fs.existsSync(tracePath)) {
    const err = new Error(`Trace file not found: ${options.tracePath || '(empty)'}`);
    err.code = 'TRACE_NOT_FOUND';
    throw err;
  }
  const parsed = parseTraceJsonl(tracePath);
  const html = renderTraceReportHtml(parsed.events, { title: options.title });
  let outPath = null;
  if (options.writeFile !== false) {
    const defaultOut = tracePath.replace(/\.(?:jsonl|ndjson|log)$/i, '') + '.html';
    outPath = path.resolve(options.outPath || defaultOut);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, html, 'utf8');
  }
  return {
    tracePath,
    outPath,
    htmlBytes: Buffer.byteLength(html, 'utf8'),
    invalidLines: parsed.invalidLines,
    summary: parsed.summary,
    ...(options.includeHtml ? { html } : {}),
  };
}

module.exports = {
  TRACE_SCHEMA_VERSION,
  REDACTED,
  redactString,
  redactValue,
  redactArgv,
  detectPreemption,
  extractTraceMeta,
  createTraceEvent,
  createTraceRecorder,
  summarizeTrace,
  parseTraceJsonl,
  renderTraceReportHtml,
  generateTraceReport,
};
