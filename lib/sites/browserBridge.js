'use strict';

/**
 * Browser session bridge for site adapters.
 *
 * Reuses agent-pilot's existing CDP target pool (`lib/cdp/concurrency.js`) with:
 * - Strict read-only mode (`readOnly: true`)
 * - Zero focus stealing (`background: true`, `activate: 'never'`)
 * - Same-origin tab reuse & non-destructive close protection (`keepOpen: true`, `closeOnExit: false`)
 * - Automatic `[AI]` tab strip indicator and cross-process target leases
 *
 * Also supports injecting a mock `cdp` backend for deterministic offline testing.
 */

const { ERROR_CODES, siteFail } = require('./errors');
const { assertPublicHttpUrl, detectChallengeOrBlock, detectAuthWall } = require('./urlSafety');
const { buildPageExtractExpression, htmlToMarkdown } = require('./html');

function createSiteBrowserClient(options = {}) {
  const loadCdp = () => options.cdp || require('../cdp');

  function getConfigSafe() {
    try {
      const cdp = loadCdp();
      const cfg = cdp.resolveConfig();
      const configured = Boolean(cfg && cfg.strict && cfg.profile && cfg.browser && cfg.proxy && !cfg.attachExisting);
      return { cdp, cfg, configured };
    } catch {
      return { cdp: null, cfg: null, configured: false };
    }
  }

  function isConfigured() {
    return getConfigSafe().configured;
  }

  async function withReadOnlyPage(rawUrl, fn, callOpts = {}) {
    const cleanUrl = assertPublicHttpUrl(rawUrl, { allowPrivate: Boolean(options.allowPrivate) });
    const { cdp, cfg, configured } = getConfigSafe();
    if (!configured) {
      throw siteFail(
        ERROR_CODES.BROWSER_UNAVAILABLE,
        'No strict dedicated browser profile configured. Pass --scene <name> or use direct mode.',
      );
    }
    await cdp.identity.verify();
    const timeoutMs = Math.max(1000, Math.min(120000, Number(callOpts.timeoutMs || options.timeoutMs) || 20000));
    const leaseOpts = {
      url: cleanUrl,
      port: options.port || cfg.port,
      readOnly: true,
      autoUiLock: false,
      background: true,
      activate: 'never',
      keepOpen: true,
      closeOnExit: false,
      heartbeat: true,
      onForeignAttach: callOpts.onForeignAttach || 'fail',
      leaseWaitMs: Math.min(timeoutMs, 15000),
      ...(callOpts.tabIndicator !== undefined ? { tabIndicator: callOpts.tabIndicator } : {}),
    };

    const runner = async (page) => {
      if (callOpts.waitForDom && typeof cdp.waitForDomSettled === 'function') {
        const guard = "location.protocol === 'http:' || location.protocol === 'https:'";
        await cdp.waitForDomSettled(page, guard, { quietMs: 250, timeoutMs: Math.min(timeoutMs, 5000) }).catch(() => {});
      }
      return fn(page, cdp, cleanUrl);
    };

    if (callOpts.preferExistingTab && typeof cdp.withLeasedTarget === 'function') {
      try {
        const parsed = new URL(cleanUrl);
        return await cdp.withLeasedTarget({ urlIncludes: parsed.origin }, leaseOpts, runner);
      } catch (err) {
        if (err?.code === ERROR_CODES.PLATFORM_BLOCKED || err?.code === ERROR_CODES.NEED_LOGIN) throw err;
        // Fall through to withDedicatedTab when no matching unleased tab is open.
      }
    }

    return cdp.withDedicatedTab(leaseOpts, runner);
  }

  async function extractPage(rawUrl, callOpts = {}) {
    return withReadOnlyPage(rawUrl, async (page, _cdp, cleanUrl) => {
      const expr = buildPageExtractExpression({ maxHtmlChars: callOpts.maxHtmlChars || 500000 });
      const raw = await page.evalChecked(expr);
      if (!raw || typeof raw !== 'object') {
        throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'Page extraction returned empty result');
      }
      const markdown = raw.source === 'raw-text'
        ? String(raw.text || '').trim()
        : (htmlToMarkdown(raw.html || '', { baseUrl: raw.url || cleanUrl }) || String(raw.text || '').trim());

      const blocked = detectChallengeOrBlock(raw.url || cleanUrl, `${raw.title || ''}\n${markdown}`);
      if (blocked) {
        throw siteFail(ERROR_CODES.PLATFORM_BLOCKED, blocked.message);
      }
      const authWall = detectAuthWall(raw.url || cleanUrl, `${raw.title ? `<title>${raw.title}</title>` : ''}\n${markdown}`);
      if (authWall) {
        throw siteFail(ERROR_CODES.NEED_LOGIN, authWall.message);
      }

      return {
        url: raw.url || cleanUrl,
        title: raw.title || null,
        author: raw.author || null,
        published_at: raw.publishedAt || null,
        source: raw.source || 'cdp-dom',
        markdown,
        text: raw.text || markdown,
      };
    }, { waitForDom: true, ...callOpts });
  }

  async function evaluateReadOnly(rawUrl, expression, callOpts = {}) {
    if (typeof expression !== 'string' || !expression.trim()) {
      throw siteFail(ERROR_CODES.BAD_INPUT, 'evaluateReadOnly requires a JS expression string');
    }
    return withReadOnlyPage(rawUrl, async (page) => page.evalChecked(expression), callOpts);
  }

  /**
   * Perform a strictly read-only same-origin GET JSON request inside a leased
   * logged-in background browser tab. Reuses existing browser session cookies
   * in place without ever exporting cookies or tokens.
   */
  async function fetchJsonInPage(rawPageUrl, rawApiUrl, callOpts = {}) {
    const cleanPageUrl = assertPublicHttpUrl(rawPageUrl, { allowPrivate: Boolean(options.allowPrivate) });
    const cleanApiUrl = assertPublicHttpUrl(rawApiUrl, { allowPrivate: Boolean(options.allowPrivate) });
    const pageOrigin = new URL(cleanPageUrl).origin;
    const apiOrigin = new URL(cleanApiUrl).origin;
    if (pageOrigin !== apiOrigin) {
      throw siteFail(
        ERROR_CODES.SSRF_BLOCKED,
        `fetchJsonInPage requires same-origin API URL (page=${pageOrigin}, api=${apiOrigin})`,
      );
    }
    const headers = callOpts.headers && typeof callOpts.headers === 'object' ? callOpts.headers : {};
    return withReadOnlyPage(cleanPageUrl, async (page) => {
      const expr = `(async () => {
        const res = await fetch(${JSON.stringify(cleanApiUrl)}, {
          method: 'GET',
          credentials: 'include',
          headers: ${JSON.stringify({ Accept: 'application/json', ...headers })},
        });
        const text = await res.text();
        return {
          ok: res.ok,
          status: res.status,
          url: res.url || ${JSON.stringify(cleanApiUrl)},
          contentType: String(res.headers.get('content-type') || ''),
          retryAfter: res.headers.get('retry-after'),
          text: text.slice(0, 2000000),
        };
      })()`;
      const raw = await page.evalChecked(expr);
      if (!raw || typeof raw !== 'object') {
        throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'In-page JSON fetch returned empty response');
      }
      const status = Number(raw.status || 0);
      const bodyText = String(raw.text || '');
      const blocked = detectChallengeOrBlock(raw.url || cleanApiUrl, bodyText, status);
      if (blocked || status === 412) {
        throw siteFail(
          ERROR_CODES.PLATFORM_BLOCKED,
          blocked ? blocked.message : `Upstream blocked in-page request (HTTP ${status})`,
          { status },
        );
      }
      if (status === 401 || status === 403) {
        throw siteFail(
          ERROR_CODES.NEED_LOGIN,
          `In-page API requires authenticated session (HTTP ${status})`,
          { status, hint: 'AUTH_REQUIRED: Log in manually in your dedicated browser (--scene chrome) and retry.' },
        );
      }
      if (status === 429) {
        throw siteFail(ERROR_CODES.RATE_LIMITED, 'In-page API rate limited (HTTP 429)', { status });
      }
      if (status === 404 || status === 410) {
        throw siteFail(ERROR_CODES.NOT_FOUND, `In-page API returned HTTP ${status}`, { status });
      }
      if (status >= 400) {
        throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, `In-page API returned HTTP ${status}`, { status });
      }
      let data;
      try {
        data = JSON.parse(bodyText);
      } catch {
        const looksHtml = /<(?:!doctype|html|title|script)/i.test(bodyText);
        throw siteFail(
          looksHtml ? ERROR_CODES.PLATFORM_BLOCKED : ERROR_CODES.UPSTREAM_BROKEN,
          looksHtml
            ? 'In-page API returned an HTML verification/login page instead of JSON'
            : 'In-page API returned malformed JSON',
          { status },
        );
      }
      return { url: raw.url || cleanApiUrl, status, contentType: raw.contentType, data };
    }, { preferExistingTab: true, waitForDom: false, ...callOpts });
  }

  return Object.freeze({
    isConfigured,
    withReadOnlyPage,
    extractPage,
    evaluateReadOnly,
    fetchJsonInPage,
  });
}

module.exports = {
  createSiteBrowserClient,
};
