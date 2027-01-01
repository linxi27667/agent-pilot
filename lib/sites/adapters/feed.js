'use strict';

/**
 * RSS 2.0 / Atom 1.0 / JSON Feed 1.1 public read-only adapter.
 */

const { ERROR_CODES, siteFail } = require('../errors');
const { hostMatches } = require('../urlSafety');

const FEED_URL_RE = /(\.(?:rss|atom|xml)(?:[?#].*)?$|\/(?:feed|rss|atom)(?:\/|\.json)?(?:[?#].*)?$|feed\.json(?:[?#].*)?$)/i;

module.exports = {
  site: 'feed',
  title: 'RSS / Atom / JSON Feed',
  description: 'Read and normalize RSS 2.0, Atom 1.0, and JSON Feed 1.1 news/blog feeds without extra dependencies.',
  strategy: 'public',
  domains: [],
  routePriority: 10,
  canHandle(url) {
    if (!/^https?:\/\//i.test(String(url || ''))) return false;
    return FEED_URL_RE.test(String(url || ''));
  },
  async handleUrl(url, ctx) {
    const res = await ctx.http.fetchPublic(url, {
      timeoutMs: ctx.timeoutMs,
      headers: { Accept: 'application/atom+xml,application/rss+xml,application/feed+json,application/xml,text/xml;q=0.9,*/*;q=0.5' },
    });
    const parsed = ctx.feed.parseFeed(res.text, { limit: 20 });
    return {
      command: 'read',
      backend: `feed-${parsed.format}`,
      items: parsed.items,
      meta: { feedTitle: parsed.feedTitle, feedUrl: parsed.feedUrl || res.url, format: parsed.format },
    };
  },
  commands: [
    {
      name: 'read',
      description: 'Fetch and parse an RSS, Atom, or JSON Feed URL (or pass --xml for offline parsing)',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'url', type: 'string', required: false, help: 'Feed URL' },
        { name: 'xml', type: 'string', required: false, help: 'Raw XML or JSON Feed text for offline parsing' },
        { name: 'limit', type: 'int', default: 20, help: 'Max items (1-100)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run feed read --url https://hnrss.org/frontpage --limit 10',
      async run(args, ctx) {
        if (args.xml) {
          const parsed = ctx.feed.parseFeed(args.xml, { limit: args.limit });
          return {
            backend: `local-${parsed.format}`,
            items: parsed.items,
            meta: { feedTitle: parsed.feedTitle, feedUrl: parsed.feedUrl, format: parsed.format },
          };
        }
        if (!args.url) {
          throw siteFail(ERROR_CODES.BAD_INPUT, 'Provide either --url or --xml');
        }
        const res = await ctx.http.fetchPublic(args.url, {
          timeoutMs: ctx.timeoutMs,
          headers: { Accept: 'application/atom+xml,application/rss+xml,application/feed+json,application/xml,text/xml;q=0.9,*/*;q=0.5' },
        });
        const parsed = ctx.feed.parseFeed(res.text, { limit: args.limit });
        return {
          backend: `feed-${parsed.format}`,
          items: parsed.items,
          meta: { feedTitle: parsed.feedTitle, feedUrl: parsed.feedUrl || res.url, format: parsed.format },
        };
      },
    },
    {
      name: 'batch',
      description: 'Aggregate, deduplicate, and sort items from multiple RSS, Atom, or JSON Feed URLs',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'urls', type: 'string', required: true, help: 'Comma-separated public feed URLs' },
        { name: 'limitPerFeed', type: 'int', default: 10, help: 'Max items per feed (1-50)' },
        { name: 'limit', type: 'int', default: 25, help: 'Max total items (1-200)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run feed batch --urls https://hnrss.org/frontpage,https://blog.rust-lang.org/feed.xml --limit 15',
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
