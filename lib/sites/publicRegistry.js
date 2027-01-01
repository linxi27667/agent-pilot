'use strict';

/**
 * Generic read-only HTTP Public Registry & Multi-Feed Aggregation Helper.
 *
 * Designed for public JSON registries (package registries, open catalogs,
 * paginated REST search endpoints) and RSS 2.0 / Atom 1.0 / JSON Feed 1.1
 * syndication pipelines without adding any runtime npm dependencies:
 * - Strict SSRF protection on initial URL, redirects, and pagination links
 * - Bounded multi-page fetching (maxPages 1..20) with cycle protection
 * - Optional bounded in-memory TTL response caching
 * - Honest rate-limit / block propagation (zero blind retry loops)
 * - Partial-failure transparent batch feed aggregation with deduplication
 */

const { ERROR_CODES, classifySiteError, makeItem, siteFail } = require('./errors');
const { assertPublicHttpUrl } = require('./urlSafety');
const httpMod = require('./http');
const feedMod = require('./feed');

const MAX_ALLOWED_PAGES = 20;
const DEFAULT_CACHE_MAX_ENTRIES = 64;

function getByPath(obj, dotPath) {
  if (!dotPath) return obj;
  const parts = String(dotPath).split('.').filter(Boolean);
  let cur = obj;
  for (const key of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}

function createMemoryCache({ maxEntries = DEFAULT_CACHE_MAX_ENTRIES, defaultTtlMs = 60_000 } = {}) {
  const cap = Math.max(1, Math.min(500, Number(maxEntries) || DEFAULT_CACHE_MAX_ENTRIES));
  const store = new Map();

  function get(key, nowMs = Date.now()) {
    const hit = store.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= nowMs) {
      store.delete(key);
      return null;
    }
    // Refresh insertion order (LRU-like eviction)
    store.delete(key);
    store.set(key, hit);
    return hit.value;
  }

  function set(key, value, ttlMs = defaultTtlMs, nowMs = Date.now()) {
    const effectiveTtl = Math.max(0, Number(ttlMs) || 0);
    if (effectiveTtl === 0) return;
    if (store.has(key)) store.delete(key);
    while (store.size >= cap) {
      const oldestKey = store.keys().next().value;
      if (oldestKey === undefined) break;
      store.delete(oldestKey);
    }
    store.set(key, { value, expiresAt: nowMs + effectiveTtl });
  }

  function clear() {
    store.clear();
  }

  return {
    get,
    set,
    clear,
    size: () => store.size,
  };
}

function buildUrlWithQuery(baseUrl, pathPart, queryObj) {
  const resolved = pathPart ? new URL(pathPart, baseUrl) : new URL(baseUrl);
  if (queryObj && typeof queryObj === 'object') {
    for (const [k, v] of Object.entries(queryObj)) {
      if (v === undefined || v === null || v === '') continue;
      resolved.searchParams.set(k, String(v));
    }
  }
  return resolved.toString();
}

function defaultMapRegistryRecord(row, fields = {}, fallbackUrl = null) {
  if (!row || typeof row !== 'object') {
    return makeItem({ title: String(row ?? ''), url: fallbackUrl, raw: row });
  }
  const titleVal = fields.titleField ? getByPath(row, fields.titleField) : (row.title ?? row.name ?? row.id ?? null);
  const urlVal = fields.urlField ? getByPath(row, fields.urlField) : (row.html_url ?? row.url ?? row.homepage ?? fallbackUrl);
  const authorVal = fields.authorField ? getByPath(row, fields.authorField) : (row.author?.name ?? row.author ?? row.owner?.login ?? row.publisher ?? null);
  const dateVal = fields.dateField ? getByPath(row, fields.dateField) : (row.published_at ?? row.updated_at ?? row.created_at ?? row.date ?? null);
  const textVal = fields.textField ? getByPath(row, fields.textField) : (row.description ?? row.summary ?? row.text ?? null);

  return makeItem({
    title: titleVal !== undefined && titleVal !== null ? String(titleVal) : null,
    url: urlVal ? String(urlVal) : fallbackUrl,
    author: authorVal !== undefined && authorVal !== null ? String(authorVal) : null,
    publishedAt: dateVal !== undefined && dateVal !== null ? String(dateVal) : null,
    text: textVal !== undefined && textVal !== null ? String(textVal) : null,
    raw: row,
  });
}

async function fetchPublicRegistry(options = {}) {
  const {
    baseUrl,
    path: pathPart = '',
    query = {},
    headers = {},
    itemsPath = '',
    fields = {},
    mapItem = null,
    nextPage = null,
    nextPath = '',
    maxPages = 1,
    limit = 50,
    timeoutMs = httpMod.DEFAULT_TIMEOUT_MS,
    allowPrivate = false,
    fetchImpl,
    signal,
    cache = null,
    cacheTtlMs = 0,
    nowMs = () => Date.now(),
  } = options;

  if (!baseUrl || typeof baseUrl !== 'string') {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'fetchPublicRegistry requires a public baseUrl');
  }

  const pageCap = Math.max(1, Math.min(MAX_ALLOWED_PAGES, Number(maxPages) || 1));
  const itemCap = Math.max(1, Math.min(500, Number(limit) || 50));

  let currentUrl = assertPublicHttpUrl(buildUrlWithQuery(baseUrl, pathPart, query), { allowPrivate });
  const initialOrigin = new URL(currentUrl).origin;
  const visited = new Set();
  const items = [];
  let pagesFetched = 0;
  let cacheHits = 0;
  let lastMeta = {};

  while (currentUrl && pagesFetched < pageCap && items.length < itemCap) {
    if (visited.has(currentUrl)) break;
    visited.add(currentUrl);

    let payload;
    let resolvedUrl = currentUrl;
    const cached = cache && cacheTtlMs > 0 ? cache.get(currentUrl, nowMs()) : null;
    if (cached) {
      payload = cached.data;
      resolvedUrl = cached.url || currentUrl;
      cacheHits += 1;
    } else {
      const res = await httpMod.fetchJson(currentUrl, {
        headers,
        timeoutMs,
        allowPrivate,
        fetchImpl,
        signal,
      });
      payload = res.data;
      resolvedUrl = res.url || currentUrl;
      if (cache && cacheTtlMs > 0) {
        cache.set(currentUrl, { data: payload, url: resolvedUrl }, cacheTtlMs, nowMs());
      }
    }

    pagesFetched += 1;
    const extracted = itemsPath ? getByPath(payload, itemsPath) : payload;
    const rows = Array.isArray(extracted)
      ? extracted
      : (extracted && typeof extracted === 'object' ? [extracted] : []);

    for (const row of rows) {
      if (items.length >= itemCap) break;
      const mapped = typeof mapItem === 'function'
        ? mapItem(row, { page: pagesFetched, url: resolvedUrl, payload })
        : defaultMapRegistryRecord(row, fields, resolvedUrl);
      if (mapped) items.push(mapped);
    }

    lastMeta = {
      lastUrl: resolvedUrl,
      totalHint: payload?.total ?? payload?.meta?.total ?? payload?.count ?? undefined,
    };

    let nextRaw = null;
    if (typeof nextPage === 'function') {
      nextRaw = nextPage(payload, { page: pagesFetched, currentUrl: resolvedUrl, itemsCount: items.length });
    } else if (nextPath) {
      nextRaw = getByPath(payload, nextPath);
    }

    if (!nextRaw || typeof nextRaw !== 'string') break;
    const resolvedNext = new URL(nextRaw, resolvedUrl).toString();
    const safeNext = assertPublicHttpUrl(resolvedNext, { allowPrivate });
    if (new URL(safeNext).origin !== initialOrigin && !options.allowCrossOriginPagination) {
      throw siteFail(
        ERROR_CODES.SSRF_BLOCKED,
        `Pagination link changed origin from ${initialOrigin} to ${new URL(safeNext).origin}`,
      );
    }
    currentUrl = safeNext;
  }

  return {
    backend: 'public-registry-http',
    items,
    meta: {
      pagesFetched,
      cacheHits,
      cacheHit: cacheHits > 0 && cacheHits === pagesFetched,
      truncated: items.length >= itemCap,
      ...(lastMeta.totalHint !== undefined ? { totalHint: lastMeta.totalHint } : {}),
    },
  };
}

function canonicalFeedItemKey(item) {
  if (item?.url) {
    try {
      const u = new URL(item.url);
      u.hash = '';
      return `url:${u.toString().replace(/\/+$/, '').toLowerCase()}`;
    } catch {
      return `url:${String(item.url).toLowerCase()}`;
    }
  }
  return `title:${String(item?.title || '').trim().toLowerCase()}`;
}

function parseTimestampMs(raw) {
  if (!raw) return 0;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : 0;
}

async function fetchFeedsBatch(rawUrls, options = {}) {
  const list = Array.isArray(rawUrls)
    ? rawUrls
    : String(rawUrls || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'Provide at least one public RSS, Atom, or JSON Feed URL');
  }
  if (list.length > 25) {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'Batch feed aggregation accepts at most 25 URLs per request');
  }

  const limitPerFeed = Math.max(1, Math.min(50, Number(options.limitPerFeed) || 10));
  const maxTotal = Math.max(1, Math.min(200, Number(options.maxTotal ?? options.limit) || 30));
  const dedupe = options.dedupe !== false;
  const allowPrivate = Boolean(options.allowPrivate);
  const timeoutMs = Math.max(500, Math.min(120000, Number(options.timeoutMs) || httpMod.DEFAULT_TIMEOUT_MS));

  const cleanUrls = list.map((u) => assertPublicHttpUrl(u, { allowPrivate }));
  const feedsMeta = [];
  const errors = [];
  const combined = [];

  await Promise.all(cleanUrls.map(async (url) => {
    try {
      const res = await httpMod.fetchPublic(url, {
        timeoutMs,
        allowPrivate,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
        headers: {
          Accept: 'application/atom+xml,application/rss+xml,application/feed+json,application/xml,text/xml;q=0.9,*/*;q=0.5',
        },
      });
      const parsed = feedMod.parseFeed(res.text, { limit: limitPerFeed });
      feedsMeta.push({
        url: res.url,
        title: parsed.feedTitle,
        format: parsed.format,
        count: parsed.items.length,
      });
      for (const item of parsed.items) {
        combined.push({
          ...item,
          raw: {
            ...(item.raw && typeof item.raw === 'object' ? item.raw : {}),
            feed_title: parsed.feedTitle,
            feed_url: parsed.feedUrl || res.url,
            feed_format: parsed.format,
          },
        });
      }
    } catch (err) {
      const classified = classifySiteError(err);
      errors.push({
        url,
        code: classified.code,
        message: classified.safeMessage,
        disposition: classified.disposition,
      });
    }
  }));

  if (feedsMeta.length === 0 && errors.length > 0) {
    const first = errors[0];
    throw siteFail(first.code, `All ${errors.length} feed requests failed (first: ${first.message})`);
  }

  let output = combined;
  if (dedupe) {
    const seen = new Set();
    output = [];
    for (const item of combined) {
      const key = canonicalFeedItemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      output.push(item);
    }
  }

  output.sort((a, b) => parseTimestampMs(b.published_at) - parseTimestampMs(a.published_at));
  const sliced = output.slice(0, maxTotal);

  return {
    backend: 'feed-batch-http',
    items: sliced,
    meta: {
      requestedFeeds: cleanUrls.length,
      succeededFeeds: feedsMeta.length,
      failedFeeds: errors.length,
      dedupedFrom: combined.length,
      feeds: feedsMeta,
      ...(errors.length ? { errors } : {}),
    },
  };
}

module.exports = {
  MAX_ALLOWED_PAGES,
  getByPath,
  createMemoryCache,
  buildUrlWithQuery,
  defaultMapRegistryRecord,
  fetchPublicRegistry,
  fetchFeedsBatch,
};
