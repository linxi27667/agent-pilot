'use strict';

/**
 * Generic Public Registry & Multi-Feed Read-Only HTTP Adapter (`registry`).
 *
 * Demonstrates and exposes `lib/sites/publicRegistry.js` directly via CLI & MCP:
 * - `query`: Query any public read-only JSON registry with dot-path mapping & bounded pagination
 * - `crates`: Search Rust crates via the public crates.io JSON API
 * - `pypi`: Inspect Python package metadata via the public PyPI JSON API
 * - `feeds`: Aggregate and deduplicate multiple RSS 2.0 / Atom 1.0 / JSON Feed 1.1 feeds
 */

const { ERROR_CODES, makeItem, siteFail } = require('../errors');
const { hostMatches } = require('../urlSafety');

const CRATES_API = 'https://crates.io/api/v1/crates';
const PYPI_API = 'https://pypi.org/pypi';

module.exports = {
  site: 'registry',
  title: 'Public Registries & Multi-Feed Aggregator',
  description: 'Read-only HTTP queries for generic public JSON registries (with bounded pagination), crates.io, PyPI, and batched RSS/Atom/JSON feeds.',
  strategy: 'public',
  domains: ['crates.io', 'pypi.org'],
  requiresAuth: false,
  routePriority: 16,
  sourceAttribution: 'agent-pilot native public registry helper',
  canHandle(url) {
    return (
      (hostMatches(url, 'crates.io') && /\/crates\/[a-z0-9_-]+/i.test(url))
      || (hostMatches(url, 'pypi.org') && /\/project\/[a-z0-9._-]+/i.test(url))
    );
  },
  async handleUrl(url, ctx) {
    if (hostMatches(url, 'crates.io')) {
      const m = String(url).match(/\/crates\/([a-z0-9_-]+)/i);
      if (m) {
        const res = await ctx.http.fetchJson(`${CRATES_API}/${encodeURIComponent(m[1])}`);
        const c = res.data?.crate || {};
        return {
          command: 'crates',
          backend: 'crates-io-api',
          items: [
            makeItem({
              title: `${c.name || m[1]}@${c.max_stable_version || c.max_version || 'unknown'}`,
              url: `https://crates.io/crates/${c.name || m[1]}`,
              publishedAt: c.updated_at || c.created_at || null,
              text: c.description || null,
              raw: {
                name: c.name || m[1],
                max_version: c.max_version || null,
                downloads: c.downloads ?? null,
                recent_downloads: c.recent_downloads ?? null,
                repository: c.repository || null,
                documentation: c.documentation || null,
              },
            }),
          ],
        };
      }
    }
    const m = String(url).match(/\/project\/([a-z0-9._-]+)/i);
    if (!m) {
      throw siteFail(ERROR_CODES.BAD_INPUT, `Unsupported registry URL: ${url}`);
    }
    const pkg = m[1];
    const res = await ctx.http.fetchJson(`${PYPI_API}/${encodeURIComponent(pkg)}/json`);
    const info = res.data?.info || {};
    return {
      command: 'pypi',
      backend: 'pypi-json-api',
      items: [
        makeItem({
          title: `${info.name || pkg}@${info.version || 'unknown'}`,
          url: info.package_url || `https://pypi.org/project/${pkg}/`,
          author: info.author || info.maintainer || null,
          text: info.summary || null,
          raw: {
            name: info.name || pkg,
            version: info.version || null,
            license: info.license || null,
            requires_python: info.requires_python || null,
            home_page: info.home_page || null,
          },
        }),
      ],
    };
  },
  commands: [
    {
      name: 'query',
      description: 'Query any public read-only JSON registry endpoint with optional dot-path extraction and bounded pagination',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'url', type: 'string', required: true, help: 'Public https:// JSON registry endpoint URL' },
        { name: 'itemsPath', type: 'string', default: '', help: 'Dot-path to records array (e.g. data.items or crates)' },
        { name: 'nextPath', type: 'string', default: '', help: 'Optional dot-path to next-page URL' },
        { name: 'titleField', type: 'string', default: '', help: 'Optional dot-path for item title' },
        { name: 'urlField', type: 'string', default: '', help: 'Optional dot-path for item url' },
        { name: 'authorField', type: 'string', default: '', help: 'Optional dot-path for item author' },
        { name: 'dateField', type: 'string', default: '', help: 'Optional dot-path for item published_at' },
        { name: 'textField', type: 'string', default: '', help: 'Optional dot-path for item text/summary' },
        { name: 'maxPages', type: 'int', default: 1, help: 'Max pages to follow (1-20)' },
        { name: 'limit', type: 'int', default: 25, help: 'Max items to return (1-200)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run registry query --url https://crates.io/api/v1/crates?q=serde --itemsPath crates --limit 5',
      async run(args, ctx) {
        return ctx.registry.fetchPublicRegistry({
          baseUrl: args.url,
          itemsPath: args.itemsPath || '',
          nextPath: args.nextPath || '',
          fields: {
            titleField: args.titleField || '',
            urlField: args.urlField || '',
            authorField: args.authorField || '',
            dateField: args.dateField || '',
            textField: args.textField || '',
          },
          maxPages: args.maxPages,
          limit: args.limit,
          timeoutMs: ctx.timeoutMs,
          allowPrivate: ctx.allowPrivate,
          fetchImpl: ctx.fetchImpl,
          signal: ctx.signal,
        });
      },
    },
    {
      name: 'crates',
      description: 'Search Rust crates via the public crates.io JSON API',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: true, help: 'Crate search keyword' },
        { name: 'limit', type: 'int', default: 10, help: 'Max crates (1-50)' },
      ],
      columns: ['title', 'url', 'published_at'],
      example: 'node cli/agent.cjs site run registry crates --query "tauri" --limit 5',
      async run(args, ctx) {
        const capped = Math.max(1, Math.min(50, Number(args.limit) || 10));
        return ctx.registry.fetchPublicRegistry({
          baseUrl: CRATES_API,
          query: { q: args.query, per_page: capped },
          itemsPath: 'crates',
          limit: capped,
          timeoutMs: ctx.timeoutMs,
          allowPrivate: ctx.allowPrivate,
          fetchImpl: ctx.fetchImpl,
          signal: ctx.signal,
          mapItem: (c) => makeItem({
            title: `${c.name}@${c.max_stable_version || c.max_version || 'unknown'}`,
            url: `https://crates.io/crates/${c.name}`,
            publishedAt: c.updated_at || c.created_at || null,
            text: c.description || null,
            raw: {
              name: c.name,
              max_version: c.max_version || null,
              downloads: c.downloads ?? 0,
              recent_downloads: c.recent_downloads ?? 0,
              repository: c.repository || null,
            },
          }),
        });
      },
    },
    {
      name: 'pypi',
      description: 'Read Python package metadata from the public PyPI JSON API',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'package', type: 'string', required: true, help: 'PyPI package name (e.g. httpx, pydantic)' },
      ],
      columns: ['title', 'url', 'author'],
      example: 'node cli/agent.cjs site run registry pypi --package httpx',
      async run(args, ctx) {
        const pkgName = String(args.package || '').trim();
        if (!pkgName || !/^[a-zA-Z0-9._-]+$/.test(pkgName)) {
          throw siteFail(ERROR_CODES.BAD_INPUT, `Invalid PyPI package name "${pkgName}"`);
        }
        const res = await ctx.http.fetchJson(`${PYPI_API}/${encodeURIComponent(pkgName)}/json`);
        const info = res.data?.info || {};
        return {
          backend: 'pypi-json-api',
          items: [
            makeItem({
              title: `${info.name || pkgName}@${info.version || 'unknown'}`,
              url: info.package_url || `https://pypi.org/project/${pkgName}/`,
              author: info.author || info.maintainer || null,
              text: info.summary || null,
              raw: {
                name: info.name || pkgName,
                version: info.version || null,
                license: info.license || null,
                requires_python: info.requires_python || null,
                home_page: info.home_page || null,
                project_urls: info.project_urls || null,
              },
            }),
          ],
        };
      },
    },
    {
      name: 'feeds',
      description: 'Aggregate, deduplicate, and sort items from multiple RSS 2.0 / Atom 1.0 / JSON Feed 1.1 URLs',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'urls', type: 'string', required: true, help: 'Comma-separated list of public feed URLs' },
        { name: 'limitPerFeed', type: 'int', default: 10, help: 'Max items per feed (1-50)' },
        { name: 'limit', type: 'int', default: 25, help: 'Max total items after dedupe (1-200)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run registry feeds --urls https://hnrss.org/frontpage,https://blog.rust-lang.org/feed.xml --limit 15',
      async run(args, ctx) {
        return ctx.registry.fetchFeedsBatch(args.urls, {
          limitPerFeed: args.limitPerFeed,
          maxTotal: args.limit,
          timeoutMs: ctx.timeoutMs,
          allowPrivate: ctx.allowPrivate,
          fetchImpl: ctx.fetchImpl,
          signal: ctx.signal,
        });
      },
    },
  ],
};
