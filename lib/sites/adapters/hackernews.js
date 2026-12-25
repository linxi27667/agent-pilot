'use strict';

/**
 * Hacker News public read-only site adapter.
 *
 * Adapted from OpenCLI (`clis/hackernews/top.js`, Apache-2.0 License,
 * https://github.com/jackwener/OpenCLI).
 */

const { ERROR_CODES, makeItem, unixToIso, siteFail } = require('../errors');
const { hostMatches } = require('../urlSafety');

const HN_FIREBASE = 'https://hacker-news.firebaseio.com/v0';
const HN_ALGOLIA = 'https://hn.algolia.com/api/v1';

async function fetchStoriesList(feedName, limit, ctx) {
  const capped = Math.max(1, Math.min(30, Number(limit) || 10));
  const idsRes = await ctx.http.fetchJson(`${HN_FIREBASE}/${feedName}stories.json`);
  const ids = Array.isArray(idsRes.data) ? idsRes.data.slice(0, capped + 5) : [];
  const items = [];
  for (const id of ids) {
    if (items.length >= capped) break;
    const itemRes = await ctx.http.fetchJson(`${HN_FIREBASE}/item/${encodeURIComponent(id)}.json`);
    const entry = itemRes.data;
    if (!entry || entry.deleted || entry.dead || !entry.title) continue;
    items.push(makeItem({
      title: entry.title,
      url: entry.url || `https://news.ycombinator.com/item?id=${entry.id}`,
      author: entry.by || null,
      publishedAt: unixToIso(entry.time),
      text: entry.text || null,
      raw: {
        id: entry.id,
        score: entry.score ?? 0,
        comments: entry.descendants ?? 0,
        discussion_url: `https://news.ycombinator.com/item?id=${entry.id}`,
      },
    }));
  }
  return { backend: 'hn-firebase', items };
}

async function fetchHnItem(idOrUrl, ctx) {
  const match = String(idOrUrl || '').match(/(\d+)/);
  if (!match) {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'Provide a Hacker News item id or news.ycombinator.com/item?id=<N> URL');
  }
  const id = match[1];
  const res = await ctx.http.fetchJson(`${HN_FIREBASE}/item/${id}.json`);
  const entry = res.data;
  if (!entry || !entry.id) {
    throw siteFail(ERROR_CODES.NOT_FOUND, `Hacker News item ${id} not found`);
  }
  return {
    backend: 'hn-firebase',
    items: [
      makeItem({
        title: entry.title || `HN Item ${entry.id}`,
        url: entry.url || `https://news.ycombinator.com/item?id=${entry.id}`,
        author: entry.by || null,
        publishedAt: unixToIso(entry.time),
        text: entry.text ? ctx.html.htmlToMarkdown(entry.text) : null,
        raw: {
          id: entry.id,
          type: entry.type,
          score: entry.score ?? null,
          comments: entry.descendants ?? (Array.isArray(entry.kids) ? entry.kids.length : 0),
          discussion_url: `https://news.ycombinator.com/item?id=${entry.id}`,
        },
      }),
    ],
  };
}

module.exports = {
  site: 'hackernews',
  title: 'Hacker News',
  description: 'Read Hacker News top/new/best stories, items, and search via Firebase and Algolia public APIs.',
  strategy: 'public',
  domains: ['news.ycombinator.com'],
  routePriority: 15,
  sourceAttribution: 'Adapted from OpenCLI (Apache-2.0)',
  canHandle(url) {
    return hostMatches(url, 'news.ycombinator.com') && /[?&]id=\d+/.test(url);
  },
  async handleUrl(url, ctx) {
    const idMatch = url.match(/[?&]id=(\d+)/);
    return { ...(await fetchHnItem(idMatch ? idMatch[1] : url, ctx)), command: 'item' };
  },
  commands: [
    {
      name: 'top',
      description: 'Hacker News top stories',
      access: 'read',
      strategy: 'public',
      args: [{ name: 'limit', type: 'int', default: 10, help: 'Max stories (1-30)' }],
      columns: ['title', 'url', 'author', 'published_at'],
      run: (args, ctx) => fetchStoriesList('top', args.limit, ctx),
    },
    {
      name: 'new',
      description: 'Hacker News newest stories',
      access: 'read',
      strategy: 'public',
      args: [{ name: 'limit', type: 'int', default: 10, help: 'Max stories (1-30)' }],
      columns: ['title', 'url', 'author', 'published_at'],
      run: (args, ctx) => fetchStoriesList('new', args.limit, ctx),
    },
    {
      name: 'best',
      description: 'Hacker News best stories',
      access: 'read',
      strategy: 'public',
      args: [{ name: 'limit', type: 'int', default: 10, help: 'Max stories (1-30)' }],
      columns: ['title', 'url', 'author', 'published_at'],
      run: (args, ctx) => fetchStoriesList('best', args.limit, ctx),
    },
    {
      name: 'item',
      description: 'Read a single Hacker News item by ID or URL',
      access: 'read',
      strategy: 'public',
      args: [{ name: 'target', type: 'string', required: true, help: 'Item ID or URL' }],
      columns: ['title', 'url', 'author', 'published_at'],
      run: (args, ctx) => fetchHnItem(args.target, ctx),
    },
    {
      name: 'search',
      description: 'Search Hacker News stories via Algolia public API',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: true, help: 'Search keyword' },
        { name: 'limit', type: 'int', default: 10, help: 'Max results (1-30)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const capped = Math.max(1, Math.min(30, Number(args.limit) || 10));
        const res = await ctx.http.fetchJson(
          `${HN_ALGOLIA}/search?query=${encodeURIComponent(args.query)}&hitsPerPage=${capped}&tags=story`,
        );
        const hits = Array.isArray(res.data?.hits) ? res.data.hits : [];
        return {
          backend: 'hn-algolia',
          items: hits.slice(0, capped).map((hit) => makeItem({
            title: hit.title || hit.story_title || null,
            url: hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`,
            author: hit.author || null,
            publishedAt: hit.created_at || null,
            text: hit.story_text || null,
            raw: {
              id: hit.objectID,
              points: hit.points ?? 0,
              comments: hit.num_comments ?? 0,
              discussion_url: `https://news.ycombinator.com/item?id=${hit.objectID}`,
            },
          })),
        };
      },
    },
  ],
};
