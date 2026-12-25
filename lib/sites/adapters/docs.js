'use strict';

/**
 * Technical documentation and package/paper intelligence adapter (MDN, npm, arXiv).
 *
 * Endpoints adapted from OpenCLI (`clis/mdn/search.js`, `clis/arxiv/search.js`,
 * Apache-2.0 License, https://github.com/jackwener/OpenCLI).
 */

const { ERROR_CODES, makeItem, siteFail } = require('../errors');

const MDN_BASE = 'https://developer.mozilla.org';
const MDN_LOCALES = new Set(['en-US', 'de', 'es', 'fr', 'ja', 'ko', 'pt-BR', 'ru', 'zh-CN', 'zh-TW']);
const NPM_REGISTRY = 'https://registry.npmjs.org';
const arxiv = require('../arxiv');

module.exports = {
  site: 'docs',
  title: 'Tech Docs & Research (MDN / npm / arXiv)',
  description: 'Zero-key read-only lookups for MDN Web Docs, npm registry metadata, and arXiv papers.',
  strategy: 'public',
  domains: ['developer.mozilla.org', 'npmjs.com', 'arxiv.org'],
  sourceAttribution: 'Adapted from OpenCLI (Apache-2.0)',
  commands: [
    {
      name: 'mdn',
      description: 'Search MDN Web Docs',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: true, help: 'Keyword (e.g. fetch, AbortController)' },
        { name: 'locale', type: 'string', default: 'en-US', help: 'en-US | zh-CN | ja | ...' },
        { name: 'limit', type: 'int', default: 5, help: 'Max results (1-25)' },
      ],
      columns: ['title', 'url', 'text'],
      example: 'node cli/agent.cjs site run docs mdn --query "AbortController" --locale zh-CN',
      async run(args, ctx) {
        const locale = String(args.locale || 'en-US').trim();
        if (!MDN_LOCALES.has(locale)) {
          throw siteFail(ERROR_CODES.BAD_INPUT, `Unsupported MDN locale "${locale}". Allowed: ${[...MDN_LOCALES].join(', ')}`);
        }
        const capped = Math.max(1, Math.min(25, Number(args.limit) || 5));
        const url = `${MDN_BASE}/api/v1/search?q=${encodeURIComponent(args.query)}&locale=${encodeURIComponent(locale)}&size=${capped}`;
        const res = await ctx.http.fetchJson(url);
        const docs = Array.isArray(res.data?.documents) ? res.data.documents : [];
        return {
          backend: 'mdn-api',
          items: docs.slice(0, capped).map((doc) => makeItem({
            title: doc.title || null,
            url: doc.mdn_url ? `${MDN_BASE}${doc.mdn_url}` : null,
            text: doc.summary ? String(doc.summary).replace(/\s+/g, ' ').trim() : null,
            raw: { slug: doc.slug || null, locale: doc.locale || locale, score: doc.score ?? null },
          })),
        };
      },
    },
    {
      name: 'npm',
      description: 'Read npm package summary (latest version, license, repository, deps count)',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'package', type: 'string', required: true, help: 'Package name (e.g. ws or @scope/pkg)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run docs npm --package ws',
      async run(args, ctx) {
        const pkgName = String(args.package || '').trim();
        if (!pkgName || pkgName.includes('..') || /\s/.test(pkgName)) {
          throw siteFail(ERROR_CODES.BAD_INPUT, `Invalid npm package name "${pkgName}"`);
        }
        const encoded = pkgName.startsWith('@')
          ? `@${encodeURIComponent(pkgName.slice(1))}`
          : encodeURIComponent(pkgName);
        const res = await ctx.http.fetchJson(`${NPM_REGISTRY}/${encoded}`);
        const data = res.data || {};
        const latestTag = data['dist-tags']?.latest || null;
        const latest = latestTag && data.versions ? data.versions[latestTag] : null;
        const publishedAt = latestTag && data.time ? data.time[latestTag] : null;
        const repoRaw = latest?.repository?.url || data.repository?.url || null;
        return {
          backend: 'npm-registry',
          items: [
            makeItem({
              title: `${data.name || pkgName}@${latestTag || 'unknown'}`,
              url: `https://www.npmjs.com/package/${pkgName}`,
              author: typeof data.author === 'string' ? data.author : (data.author?.name || null),
              publishedAt,
              text: data.description || latest?.description || null,
              raw: {
                name: data.name || pkgName,
                latest: latestTag,
                license: latest?.license || data.license || null,
                homepage: data.homepage || null,
                repository: repoRaw,
                dependenciesCount: latest?.dependencies ? Object.keys(latest.dependencies).length : 0,
              },
            }),
          ],
        };
      },
    },
    {
      name: 'arxiv',
      description: 'Search arXiv papers via official Atom API',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: true, help: 'Search keyword' },
        { name: 'limit', type: 'int', default: 5, help: 'Max papers (1-25)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run docs arxiv --query "attention is all you need" --limit 5',
      async run(args, ctx) {
        const capped = Math.max(1, Math.min(25, Number(args.limit) || 5));
        const url = `${arxiv.ARXIV_API_BASE}?search_query=${encodeURIComponent(`all:${args.query}`)}&max_results=${capped}&sortBy=relevance`;
        const res = await ctx.http.fetchPublic(url, { headers: { Accept: 'application/atom+xml,application/xml' } });
        const parsed = arxiv.parseArxivEntries(res.text, { limit: capped });
        return {
          backend: 'arxiv-atom',
          items: parsed.entries.map((entry) => arxiv.arxivEntryToItem(entry)),
          ...(parsed.totalResults !== null ? { meta: { total_matches: parsed.totalResults } } : {}),
        };
      },
    },
  ],
};
