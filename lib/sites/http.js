'use strict';

/**
 * Bounded, SSRF-guarded read-only HTTP client for public site adapters.
 *
 * - Rejects non-public URLs before connecting AND on every redirect hop.
 * - Caps response bytes and enforces an AbortController timeout.
 * - Classifies HTTP 404/429/403-rate-limit cleanly without blind retries.
 * - Supports injecting `fetchImpl` so all adapters remain 100% unit-testable offline.
 */

const pkg = require('../../package.json');
const { ERROR_CODES, siteFail } = require('./errors');
const { assertPublicHttpUrl } = require('./urlSafety');

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_USER_AGENT = `agent-pilot/${pkg.version} (+https://github.com/linxi27667/agent-pilot)`;

async function readBoundedText(response, maxBytes) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Response exceeds ${maxBytes} byte safety limit`);
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Response exceeds ${maxBytes} byte safety limit`);
  }
  return text;
}

function parseRetryAfter(headerVal) {
  if (!headerVal) return undefined;
  const num = Number(headerVal);
  if (Number.isFinite(num) && num >= 0) return Math.ceil(num);
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  }
  return undefined;
}

async function fetchPublic(rawUrl, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw siteFail(ERROR_CODES.NEED_SETUP, 'Global fetch is unavailable; Node.js >= 22 is required');
  }
  const allowPrivate = Boolean(options.allowPrivate);
  const timeoutMs = Math.max(500, Math.min(120000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const maxBytes = Math.max(1024, Math.min(20 * 1024 * 1024, Number(options.maxBytes) || DEFAULT_MAX_BYTES));
  const maxRedirects = Math.max(0, Math.min(10, Number(options.maxRedirects ?? DEFAULT_MAX_REDIRECTS)));
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    throw siteFail(ERROR_CODES.BAD_INPUT, `Only read-only GET/HEAD methods are permitted in public HTTP helper (got ${method})`);
  }

  let currentUrl = assertPublicHttpUrl(rawUrl, { allowPrivate });
  const headers = {
    'User-Agent': DEFAULT_USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.8',
    ...(options.headers || {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(siteFail(ERROR_CODES.TIMEOUT, `HTTP request timed out after ${timeoutMs} ms`)), timeoutMs);
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      throw siteFail(ERROR_CODES.TIMEOUT, 'Request aborted before dispatch');
    }
    options.signal.addEventListener('abort', () => controller.abort(options.signal.reason), { once: true });
  }

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      let response;
      try {
        response = await fetchImpl(currentUrl, {
          method,
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        if (err?.code === ERROR_CODES.TIMEOUT || controller.signal.aborted || err?.name === 'AbortError') {
          throw siteFail(ERROR_CODES.TIMEOUT, `HTTP request timed out after ${timeoutMs} ms`);
        }
        throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Network request failed: ${err?.message || err}`);
      }

      const status = Number(response.status || 0);
      if (status >= 300 && status < 400) {
        const location = response.headers?.get?.('location');
        if (!location) {
          throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Redirect response (HTTP ${status}) missing Location header`, { status });
        }
        const resolved = new URL(location, currentUrl).toString();
        const safeResolved = assertPublicHttpUrl(resolved, { allowPrivate });
        if (options.returnRedirect) {
          return {
            url: currentUrl,
            redirectUrl: safeResolved,
            status,
            contentType: String(response.headers?.get?.('content-type') || ''),
            headers: response.headers,
            text: '',
          };
        }
        if (hop >= maxRedirects) {
          throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Too many redirects (>${maxRedirects})`, { status });
        }
        currentUrl = safeResolved;
        continue;
      }

      const contentType = String(response.headers?.get?.('content-type') || '');
      const retryAfterSeconds = parseRetryAfter(response.headers?.get?.('retry-after'));
      const rateLimitRemaining = response.headers?.get?.('x-ratelimit-remaining');
      const text = await readBoundedText(response, maxBytes);

      if (status === 404 || status === 410) {
        throw siteFail(ERROR_CODES.NOT_FOUND, `Resource returned HTTP ${status}`, { status });
      }
      if (status === 429 || (status === 403 && (rateLimitRemaining === '0' || retryAfterSeconds !== undefined))) {
        throw siteFail(ERROR_CODES.RATE_LIMITED, `Rate limited by upstream (HTTP ${status})`, {
          status,
          retryAfterSeconds,
        });
      }
      if (status === 401) {
        throw siteFail(ERROR_CODES.NEED_LOGIN, `Authentication required (HTTP 401)`, { status });
      }
      if (status >= 400) {
        throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Upstream returned HTTP ${status}`, { status });
      }

      return {
        url: currentUrl,
        status,
        contentType,
        headers: response.headers,
        text,
      };
    }
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'Exceeded redirect limit');
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(rawUrl, options = {}) {
  const res = await fetchPublic(rawUrl, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options.headers || {}),
    },
  });
  try {
    return {
      ...res,
      data: JSON.parse(res.text),
    };
  } catch (err) {
    throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `Malformed JSON response: ${err?.message || err}`);
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_REDIRECTS,
  DEFAULT_USER_AGENT,
  fetchPublic,
  fetchJson,
};
