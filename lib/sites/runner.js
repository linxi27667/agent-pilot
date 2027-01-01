'use strict';

/**
 * Unified executor for site adapters and URL auto-routing (`site run` / `site fetch`).
 */

const {
  ERROR_CODES,
  buildEnvelope,
  classifySiteError,
  makeItem,
  siteFail,
} = require('./errors');
const httpMod = require('./http');
const htmlMod = require('./html');
const feedMod = require('./feed');
const arxivMod = require('./arxiv');
const publicRegistryMod = require('./publicRegistry');
const { assertPublicHttpUrl, detectChallengeOrBlock, detectAuthWall } = require('./urlSafety');
const { getAdapter, resolveAdapterForUrl } = require('./registry');
const { createSiteBrowserClient } = require('./browserBridge');

function coerceArgs(rawArgs = {}, schemaArgs = []) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'Adapter arguments must be a key/value object');
  }
  const coerced = { ...rawArgs };
  for (const spec of schemaArgs) {
    let val = coerced[spec.name];
    if (val === undefined && spec.default !== undefined) {
      val = spec.default;
      coerced[spec.name] = val;
    }
    if (spec.required && (val === undefined || val === null || String(val).trim() === '')) {
      throw siteFail(ERROR_CODES.BAD_INPUT, `Missing required argument "${spec.name}"`);
    }
    if (val === undefined || val === null) continue;
    if (spec.type === 'int') {
      const n = Number(val);
      if (!Number.isInteger(n)) {
        throw siteFail(ERROR_CODES.BAD_INPUT, `Argument "${spec.name}" must be an integer`);
      }
      coerced[spec.name] = n;
    } else if (spec.type === 'number') {
      const n = Number(val);
      if (!Number.isFinite(n)) {
        throw siteFail(ERROR_CODES.BAD_INPUT, `Argument "${spec.name}" must be a number`);
      }
      coerced[spec.name] = n;
    } else if (spec.type === 'boolean') {
      if (typeof val === 'string') {
        coerced[spec.name] = ['1', 'true', 'yes', 'on'].includes(val.toLowerCase());
      } else {
        coerced[spec.name] = Boolean(val);
      }
    } else if (spec.type === 'string') {
      coerced[spec.name] = String(val);
    }
    if (Array.isArray(spec.choices) && !spec.choices.includes(coerced[spec.name])) {
      throw siteFail(ERROR_CODES.BAD_INPUT, `Argument "${spec.name}" must be one of: ${spec.choices.join(', ')}`);
    }
  }
  return coerced;
}

function buildContext(options = {}) {
  const timeoutMs = Math.max(500, Math.min(120000, Number(options.timeoutMs) || httpMod.DEFAULT_TIMEOUT_MS));
  const allowPrivate = Boolean(options.allowPrivate);
  const fetchImpl = options.fetchImpl;
  const http = {
    fetchPublic: (url, opts = {}) => httpMod.fetchPublic(url, {
      timeoutMs,
      allowPrivate,
      fetchImpl,
      signal: options.signal,
      ...opts,
    }),
    fetchJson: (url, opts = {}) => httpMod.fetchJson(url, {
      timeoutMs,
      allowPrivate,
      fetchImpl,
      signal: options.signal,
      ...opts,
    }),
  };
  const browser = options.browser || createSiteBrowserClient({
    cdp: options.cdp,
    port: options.port,
    timeoutMs,
    allowPrivate,
    noActivate: options.noActivate !== false,
  });
  return {
    http,
    html: htmlMod,
    feed: feedMod,
    arxiv: arxivMod,
    registry: publicRegistryMod,
    fetchImpl,
    browser,
    makeItem,
    assertPublicHttpUrl: (u) => assertPublicHttpUrl(u, { allowPrivate }),
    detectChallengeOrBlock,
    detectAuthWall,
    timeoutMs,
    signal: options.signal,
    env: options.env || process.env,
    mode: options.mode || 'auto',
    readOnly: options.readOnly !== false,
    allowPrivate,
  };
}

async function runAdapterCommand(siteName, commandName, rawArgs = {}, options = {}) {
  const startedAt = Date.now();
  let adapter = null;
  let cmd = null;
  try {
    adapter = getAdapter(siteName, options);
    if (!adapter) {
      throw siteFail(ERROR_CODES.ADAPTER_NOT_FOUND, `Site adapter "${siteName}" not found`);
    }
    if (!adapter.valid) {
      throw siteFail(ERROR_CODES.ADAPTER_INVALID, `Site adapter "${siteName}" is invalid: ${adapter.errors.join('; ')}`);
    }
    cmd = adapter.commands.find((c) => c.name === commandName);
    if (!cmd) {
      const available = adapter.commands.map((c) => c.name).join(', ');
      throw siteFail(ERROR_CODES.ADAPTER_NOT_FOUND, `Command "${commandName}" not found on site "${adapter.site}" (available: ${available})`);
    }
    const readOnly = options.readOnly !== false;
    if (cmd.access === 'write' && readOnly) {
      throw siteFail(ERROR_CODES.READ_ONLY_BLOCKED, `Site command "${adapter.site}/${cmd.name}" declares write access and requires --write`);
    }
    const args = coerceArgs(rawArgs, cmd.args);
    const ctx = buildContext(options);
    const result = await cmd.run(args, ctx);
    const items = Array.isArray(result) ? result : (Array.isArray(result?.items) ? result.items : []);
    const backend = (result && typeof result === 'object' && result.backend) || (cmd.strategy === 'public' ? 'direct-http' : 'cdp-browser');
    const meta = (result && typeof result === 'object' && result.meta && typeof result.meta === 'object') ? result.meta : {};
    return buildEnvelope({
      site: adapter.site,
      command: cmd.name,
      strategy: cmd.strategy,
      backend,
      items,
      meta,
      elapsedMs: Date.now() - startedAt,
    });
  } catch (err) {
    return buildEnvelope({
      site: adapter?.site || siteName || null,
      command: cmd?.name || commandName || null,
      strategy: cmd?.strategy || adapter?.strategy || null,
      elapsedMs: Date.now() - startedAt,
      error: classifySiteError(err),
    });
  }
}

async function fetchUrl(rawUrl, options = {}) {
  const startedAt = Date.now();
  let adapter = null;
  try {
    const cleanUrl = assertPublicHttpUrl(rawUrl, { allowPrivate: Boolean(options.allowPrivate) });
    const mode = String(options.mode || 'auto').toLowerCase();
    if (!['auto', 'direct', 'browser'].includes(mode)) {
      throw siteFail(ERROR_CODES.BAD_INPUT, `Invalid fetch mode "${mode}" (expected auto|direct|browser)`);
    }
    if (mode === 'browser') {
      adapter = getAdapter('web', options);
      const ctx = buildContext({ ...options, mode: 'browser' });
      const res = await adapter.commands.find((c) => c.name === 'read').run(
        { url: cleanUrl, mode: 'browser' },
        ctx,
      );
      return buildEnvelope({
        site: 'web',
        command: 'read',
        strategy: 'cookie',
        backend: res.backend || 'cdp-browser',
        items: res.items || [],
        meta: { routedUrl: cleanUrl, ...(res.meta || {}) },
        elapsedMs: Date.now() - startedAt,
      });
    }

    adapter = resolveAdapterForUrl(cleanUrl, options);
    if (!adapter || typeof adapter.handleUrl !== 'function') {
      throw siteFail(ERROR_CODES.ADAPTER_NOT_FOUND, `No URL handler adapter registered for ${cleanUrl}`);
    }
    const ctx = buildContext({ ...options, mode });
    const res = await adapter.handleUrl(cleanUrl, ctx);
    return buildEnvelope({
      site: res.site || adapter.site,
      command: res.command || 'read',
      strategy: res.strategy || adapter.strategy,
      backend: res.backend || 'direct-http',
      items: res.items || [],
      meta: { routedUrl: cleanUrl, ...(res.meta || {}) },
      elapsedMs: Date.now() - startedAt,
    });
  } catch (err) {
    return buildEnvelope({
      site: adapter?.site || 'web',
      command: 'fetch',
      strategy: adapter?.strategy || null,
      elapsedMs: Date.now() - startedAt,
      error: classifySiteError(err),
    });
  }
}

module.exports = {
  coerceArgs,
  buildContext,
  runAdapterCommand,
  fetchUrl,
};
