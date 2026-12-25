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
const { assertPublicHttpUrl, detectChallengeOrBlock } = require('./urlSafety');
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

  return Object.freeze({
    isConfigured,
    withReadOnlyPage,
    extractPage,
    evaluateReadOnly,
  });
}

module.exports = {
  createSiteBrowserClient,
};
