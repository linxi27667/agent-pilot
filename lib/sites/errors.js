'use strict';

/**
 * Unified result envelope, item schema, and error classification for site adapters.
 *
 * Design adapted from Agent-Reach (`agent_reach/runtime/result.py`, MIT License,
 * Copyright (c) 2025 Agent Eyes) and aligned with agent-pilot's `disposition`
 * retry-safety contract (`lib/automation/errors.js`).
 */

const SCHEMA_VERSION = 1;
const MAX_MESSAGE_CHARS = 500;

const ERROR_CODES = Object.freeze({
  NEED_SETUP: 'NEED_SETUP',
  NEED_LOGIN: 'NEED_LOGIN', // Equivalent to OpenCLI's AUTH_REQUIRED gate (manual login required; never bypass).
  UPSTREAM_BROKEN: 'UPSTREAM_BROKEN',
  TIMEOUT: 'TIMEOUT',
  RATE_LIMITED: 'RATE_LIMITED',
  PLATFORM_BLOCKED: 'PLATFORM_BLOCKED',
  NOT_FOUND: 'NOT_FOUND',
  BAD_INPUT: 'BAD_INPUT',
  READ_ONLY_BLOCKED: 'READ_ONLY_BLOCKED',
  ADAPTER_NOT_FOUND: 'ADAPTER_NOT_FOUND',
  ADAPTER_INVALID: 'ADAPTER_INVALID',
  SSRF_BLOCKED: 'SSRF_BLOCKED',
  BROWSER_UNAVAILABLE: 'BROWSER_UNAVAILABLE',
});

const DEFAULT_HINTS = Object.freeze({
  [ERROR_CODES.PLATFORM_BLOCKED]: 'Stop automation and do not retry. The target returned a verification/block page; open it manually in your browser if needed.',
  [ERROR_CODES.NEED_SETUP]: 'A required local prerequisite or optional environment variable is missing. Inspect adapter info or doctor output.',
  [ERROR_CODES.NEED_LOGIN]: 'Authenticated browser session required. Log in manually in the dedicated browser profile; never store passwords in adapters.',
  [ERROR_CODES.UPSTREAM_BROKEN]: 'Upstream endpoint failed or returned an unexpected format. Avoid retrying in a loop.',
  [ERROR_CODES.TIMEOUT]: 'The request timed out. Check network connectivity or increase timeoutMs before retrying.',
  [ERROR_CODES.RATE_LIMITED]: 'Upstream reported a rate limit. Respect Retry-After and wait before retrying.',
  [ERROR_CODES.NOT_FOUND]: 'The requested resource was not found (HTTP 404 or empty lookup). Verify the URL or identifier.',
  [ERROR_CODES.BAD_INPUT]: 'Invalid adapter arguments. Run "node cli/agent.cjs site info <site>" to inspect valid options.',
  [ERROR_CODES.READ_ONLY_BLOCKED]: 'This adapter command declares write access and requires --write.',
  [ERROR_CODES.ADAPTER_NOT_FOUND]: 'No matching site adapter or command found. Run "node cli/agent.cjs site list".',
  [ERROR_CODES.ADAPTER_INVALID]: 'Site adapter definition failed validation. Run "node cli/agent.cjs site check <site>".',
  [ERROR_CODES.SSRF_BLOCKED]: 'Blocked non-public or unsafe URL target. Only public http(s) URLs without credentials are allowed.',
  [ERROR_CODES.BROWSER_UNAVAILABLE]: 'Dedicated CDP browser session is not configured or unreachable. Pass --scene <name> or use direct mode.',
});

const UNSAFE_RETRY_CODES = new Set([
  ERROR_CODES.PLATFORM_BLOCKED,
  ERROR_CODES.RATE_LIMITED,
  ERROR_CODES.NEED_LOGIN,
  ERROR_CODES.SSRF_BLOCKED,
  ERROR_CODES.READ_ONLY_BLOCKED,
]);

const SENSITIVE_QUERY_KEYS = /^(?:token|access_token|auth|api_key|apikey|key|secret|password|passwd|session|sid|cookie|sig|signature)$/i;

function scrubUrlCredentials(raw) {
  const input = String(raw || '');
  if (!input) return '';
  return input.replace(
    /(https?:\/\/)([^/\s:@?#]+):([^/\s@?#]*)@/gi,
    '$1[redacted]:[redacted]@',
  ).replace(
    /([?&])([^=&\s]+)=([^&\s]*)/g,
    (full, sep, k) => (SENSITIVE_QUERY_KEYS.test(k) ? `${sep}${k}=[redacted]` : full),
  );
}

function cleanMessage(text) {
  return scrubUrlCredentials(text).replace(/\s+/g, ' ').trim().slice(0, MAX_MESSAGE_CHARS);
}

class SiteError extends Error {
  constructor(code, message, { hint, disposition, retryAfterSeconds, status } = {}) {
    const safeMsg = cleanMessage(message) || code;
    super(safeMsg);
    this.name = 'SiteError';
    this.code = code;
    this.safeMessage = safeMsg;
    this.hint = hint || DEFAULT_HINTS[code] || '';
    this.disposition = disposition || {
      delivery: 'not_delivered',
      retry: UNSAFE_RETRY_CODES.has(code) ? 'unsafe' : 'safe',
    };
    if (retryAfterSeconds !== undefined && Number.isFinite(Number(retryAfterSeconds))) {
      this.retryAfterSeconds = Number(retryAfterSeconds);
    }
    if (status !== undefined && Number.isInteger(Number(status))) {
      this.status = Number(status);
    }
  }
}

function siteFail(code, message, extra) {
  return new SiteError(code, message, extra);
}

function classifySiteError(err) {
  if (err instanceof SiteError) return err;
  if (err && typeof err.code === 'string' && Object.hasOwn(ERROR_CODES, err.code)) {
    return new SiteError(err.code, err.safeMessage || err.message, {
      hint: err.hint,
      disposition: err.disposition,
      retryAfterSeconds: err.retryAfterSeconds,
      status: err.status,
    });
  }
  const name = err?.name || '';
  const code = err?.code || '';
  const msg = String(err?.message || err || 'Unknown error');
  if (name === 'AbortError' || name === 'TimeoutError' || code === 'ABORT_ERR' || code === 'ETIMEDOUT') {
    return new SiteError(ERROR_CODES.TIMEOUT, `Request timed out: ${msg}`);
  }
  if (code === 'READ_ONLY_BLOCKED') {
    return new SiteError(ERROR_CODES.READ_ONLY_BLOCKED, msg);
  }
  if (code === 'BROWSER_NOT_CONFIGURED' || code === 'TARGET_NOT_FOUND') {
    return new SiteError(ERROR_CODES.BROWSER_UNAVAILABLE, msg);
  }
  return new SiteError(ERROR_CODES.UPSTREAM_BROKEN, `${name ? `${name}: ` : ''}${msg}`);
}

function serializeSiteError(err) {
  const classified = classifySiteError(err);
  return {
    code: classified.code,
    message: classified.safeMessage,
    hint: classified.hint,
    disposition: classified.disposition,
    ...(classified.retryAfterSeconds !== undefined ? { retryAfterSeconds: classified.retryAfterSeconds } : {}),
    ...(classified.status !== undefined ? { status: classified.status } : {}),
  };
}

function makeItem({
  title = null,
  url = null,
  author = null,
  publishedAt = null,
  text = null,
  raw = null,
} = {}) {
  return {
    title: title ? String(title).trim() || null : null,
    url: url ? String(url).trim() || null : null,
    author: author ? String(author).trim() || null : null,
    published_at: publishedAt ? String(publishedAt).trim() || null : null,
    text: text !== null && text !== undefined ? (String(text) || null) : null,
    raw: raw === undefined ? null : raw,
  };
}

function unixToIso(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(seconds * 1000).toISOString().replace('.000Z', 'Z');
}

function buildEnvelope({
  site = null,
  command = null,
  strategy = null,
  backend = null,
  items = [],
  meta = {},
  elapsedMs = 0,
  error = null,
} = {}) {
  const errObj = error ? serializeSiteError(error) : null;
  return {
    schema_version: SCHEMA_VERSION,
    ok: errObj === null,
    site,
    command,
    strategy,
    backend: errObj ? null : backend,
    items: errObj ? [] : (Array.isArray(items) ? items : []),
    meta: {
      elapsed_ms: Math.max(0, Math.round(Number(elapsedMs) || 0)),
      ...meta,
    },
    error: errObj,
  };
}

module.exports = {
  SCHEMA_VERSION,
  ERROR_CODES,
  DEFAULT_HINTS,
  SiteError,
  siteFail,
  classifySiteError,
  serializeSiteError,
  scrubUrlCredentials,
  makeItem,
  unixToIso,
  buildEnvelope,
};
