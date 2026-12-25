'use strict';

/**
 * Batch tech intelligence aggregator (arXiv + Hacker News, optional GitHub search).
 *
 * Emits both structured digest JSON (`meta.digest`) and a ready-to-share
 * Markdown briefing (`meta.brief_markdown`) with transparent partial-failure
 * reporting (never hides a rate-limit or PLATFORM_BLOCKED source silently).
 *
 * Adapted from OpenCLI (`clis/arxiv/*`, `clis/hackernews/*`, Apache-2.0 License)
 * and Agent-Reach (`agent_reach/runtime/result.py`, MIT License).
 */

const { ERROR_CODES, classifySiteError, makeItem, unixToIso, siteFail } = require('../errors');
const arxiv = require('../arxiv');

const HN_FIREBASE = 'https://hacker-news.firebaseio.com/v0';
const HN_ALGOLIA = 'https://hn.algolia.com/api/v1';
const GITHUB_API = 'https://api.github.com';

function trimAbstract(text, maxChars = 280) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars).trim()}...`;
}

function canonicalKey(item) {
  const raw = item?.raw || {};
  if (raw.source === 'arxiv' && raw.arxiv_id) return `arxiv:${raw.arxiv_id}`;
  if (item?.url) {
    try {
      const u = new URL(item.url);
      u.hash = '';
      return `url:${u.toString().replace(/\/+$/, '').toLowerCase()}`;
    } catch {
      return `url:${String(item.url).toLowerCase()}`;
    }
  }
  if (raw.source === 'hackernews' && raw.id) return `hn:${raw.id}`;
  return `title:${String(item?.title || '').toLowerCase()}`;
}

function dedupeItems(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = canonicalKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function buildBriefMarkdown({ topic, generatedAt, arxivItems, hnItems, githubItems, errors, windowLabel }) {
  const lines = [];
  lines.push(`# Tech Intel Brief${topic ? `: ${topic}` : ''}`);
  lines.push('');
  lines.push(`- Generated: ${generatedAt}`);
  if (windowLabel) lines.push(`- Window: ${windowLabel}`);
  lines.push(`- Counts: arXiv=${arxivItems.length}, HackerNews=${hnItems.length}${githubItems.length ? `, GitHub=${githubItems.length}` : ''}${errors.length ? `, Errors=${errors.length}` : ''}`);
  lines.push('');

  if (arxivItems.length) {
    lines.push('## arXiv Papers');
    lines.push('');
    for (const p of arxivItems) {
      const cat = p.raw?.primary_category ? `[${p.raw.primary_category}] ` : '';
      const date = p.published_at ? p.published_at.slice(0, 10) : '';
      const authors = Array.isArray(p.raw?.authors) && p.raw.authors.length
        ? p.raw.authors.slice(0, 4).join(', ') + (p.raw.authors.length > 4 ? ' et al.' : '')
        : (p.author || 'Unknown');
      const pdfLink = p.raw?.pdf_url ? ` | [PDF](${p.raw.pdf_url})` : '';
      lines.push(`- **${cat}[${p.title || p.raw?.arxiv_id}](${p.url})** (${date || 'n/d'}) — ${authors}${pdfLink}`);
      if (p.text) lines.push(`  > ${trimAbstract(p.text, 240)}`);
    }
    lines.push('');
  }

  if (hnItems.length) {
    lines.push('## Hacker News');
    lines.push('');
    for (const s of hnItems) {
      const pts = s.raw?.score ?? s.raw?.points ?? 0;
      const cmts = s.raw?.comments ?? 0;
      const disc = s.raw?.discussion_url ? ` | [discuss](${s.raw.discussion_url})` : '';
      lines.push(`- **[${s.title}](${s.url})** (${pts} pts, ${cmts} comments, by ${s.author || 'unknown'})${disc}`);
    }
    lines.push('');
  }

  if (githubItems.length) {
    lines.push('## GitHub Repositories');
    lines.push('');
    for (const r of githubItems) {
      const stars = r.raw?.stars ?? 0;
      const lang = r.raw?.language || 'n/a';
      const lic = r.raw?.license || 'n/a';
      lines.push(`- **[${r.title}](${r.url})** (★ ${stars}, ${lang}, ${lic}) — ${trimAbstract(r.text || '', 160)}`);
    }
    lines.push('');
  }

  if (errors.length) {
    lines.push('## Source Warnings');
    lines.push('');
    for (const e of errors) {
      lines.push(`- **${e.source}**: \`${e.code}\` — ${e.message}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim();
}

async function fetchArxivBatch({ query, categories, days, limit, sortBy = 'submittedDate' }, ctx) {
  const capped = Math.max(1, Math.min(50, Number(limit) || 5));
  const built = arxiv.buildSearchQuery({ query, categories, days });
  const safeSort = sortBy === 'relevance' ? 'relevance' : 'submittedDate';
  const order = safeSort === 'submittedDate' ? '&sortOrder=descending' : '';
  const url = `${arxiv.ARXIV_API_BASE}?search_query=${encodeURIComponent(built.searchQuery)}&max_results=${capped}&sortBy=${safeSort}${order}`;
  const res = await ctx.http.fetchPublic(url, {
    timeoutMs: ctx.timeoutMs,
    headers: { Accept: 'application/atom+xml,application/xml' },
  });
  const blocked = ctx.detectChallengeOrBlock(res.url, res.text, res.status);
  if (blocked) throw siteFail(ERROR_CODES.PLATFORM_BLOCKED, blocked.message, { status: res.status });
  const parsed = arxiv.parseArxivEntries(res.text, { limit: capped });
  return {
    totalResults: parsed.totalResults,
    dateWindow: built.dateWindow,
    searchQuery: built.searchQuery,
    items: parsed.entries.map((entry) => arxiv.arxivEntryToItem(entry)),
  };
}

async function fetchHnBatch({ query, feed = 'top', limit = 5, minPoints = 0 }, ctx) {
  const capped = Math.max(1, Math.min(30, Number(limit) || 5));
  const threshold = Math.max(0, Number(minPoints) || 0);
  if (query && String(query).trim()) {
    const numericFilter = threshold > 0 ? `&numericFilters=points>=${Math.floor(threshold)}` : '';
    const url = `${HN_ALGOLIA}/search?query=${encodeURIComponent(String(query).trim())}&hitsPerPage=${capped}&tags=story${numericFilter}`;
    const res = await ctx.http.fetchJson(url, { timeoutMs: ctx.timeoutMs });
    const hits = Array.isArray(res.data?.hits) ? res.data.hits : [];
    return hits.slice(0, capped).map((hit) => makeItem({
      title: hit.title || hit.story_title || null,
      url: hit.url || `https://news.ycombinator.com/item?id=${hit.objectID}`,
      author: hit.author || null,
      publishedAt: hit.created_at || null,
      text: hit.story_text || null,
      raw: {
        source: 'hackernews',
        id: hit.objectID,
        score: hit.points ?? 0,
        comments: hit.num_comments ?? 0,
        discussion_url: `https://news.ycombinator.com/item?id=${hit.objectID}`,
      },
    }));
  }

  const safeFeed = ['top', 'best', 'new'].includes(feed) ? feed : 'top';
  const idsRes = await ctx.http.fetchJson(`${HN_FIREBASE}/${safeFeed}stories.json`, { timeoutMs: ctx.timeoutMs });
  const ids = Array.isArray(idsRes.data) ? idsRes.data.slice(0, Math.min(60, capped * 3 + 5)) : [];
  const items = [];
  for (const id of ids) {
    if (items.length >= capped) break;
    const itemRes = await ctx.http.fetchJson(`${HN_FIREBASE}/item/${encodeURIComponent(id)}.json`, { timeoutMs: ctx.timeoutMs });
    const entry = itemRes.data;
    if (!entry || entry.deleted || entry.dead || !entry.title) continue;
    const score = Number(entry.score ?? 0);
    if (score < threshold) continue;
    items.push(makeItem({
      title: entry.title,
      url: entry.url || `https://news.ycombinator.com/item?id=${entry.id}`,
      author: entry.by || null,
      publishedAt: unixToIso(entry.time),
      text: entry.text || null,
      raw: {
        source: 'hackernews',
        id: entry.id,
        score,
        comments: entry.descendants ?? 0,
        discussion_url: `https://news.ycombinator.com/item?id=${entry.id}`,
      },
    }));
  }
  return items;
}

async function fetchGithubBatch({ query, limit = 5 }, ctx) {
  const capped = Math.max(1, Math.min(20, Number(limit) || 5));
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const token = ctx.env?.GH_TOKEN || ctx.env?.GITHUB_TOKEN;
  if (token && String(token).trim()) {
    headers.Authorization = `Bearer ${String(token).trim()}`;
  }
  const url = `${GITHUB_API}/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=${capped}`;
  const res = await ctx.http.fetchJson(url, { headers, timeoutMs: ctx.timeoutMs });
  const rows = Array.isArray(res.data?.items) ? res.data.items : [];
  return rows.slice(0, capped).map((r) => makeItem({
    title: r.full_name || r.name,
    url: r.html_url,
    author: r.owner?.login || null,
    publishedAt: r.pushed_at || r.created_at || null,
    text: r.description || null,
    raw: {
      source: 'github',
      stars: r.stargazers_count ?? 0,
      forks: r.forks_count ?? 0,
      language: r.language || null,
      license: r.license?.spdx_id || null,
    },
  }));
}

module.exports = {
  site: 'intel',
  title: 'Tech Intel Digest (arXiv + Hacker News)',
  description: 'Batch tech intelligence aggregator combining arXiv papers, Hacker News stories, and optional GitHub search into structured JSON + Markdown briefing.',
  strategy: 'public',
  domains: [],
  sourceAttribution: 'Adapted from OpenCLI (Apache-2.0) & Agent-Reach (MIT)',
  commands: [
    {
      name: 'digest',
      description: 'Aggregate arXiv + Hacker News (and optional GitHub) into structured JSON + brief_markdown',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: false, help: 'Topic keyword (optional when categories are set)' },
        { name: 'categories', type: 'string', required: false, help: 'Comma-separated arXiv categories (e.g. cs.AI,cs.LG,cs.RO)' },
        { name: 'days', type: 'int', required: false, help: 'Lookback window in UTC days for arXiv submittedDate (1-365)' },
        { name: 'hnFeed', type: 'string', default: 'top', choices: ['top', 'best', 'new'], help: 'HN feed when no query is given' },
        { name: 'minPoints', type: 'int', default: 0, help: 'Minimum Hacker News points filter' },
        { name: 'limit', type: 'int', default: 5, help: 'Max items per source (1-25)' },
        { name: 'includeGithub', type: 'boolean', default: false, help: 'Also include top matching GitHub repositories' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run intel digest --query "browser agent" --categories cs.AI,cs.SE --limit 5',
      async run(args, ctx) {
        const query = String(args.query || '').trim();
        const categories = arxiv.parseArxivCategories(args.categories);
        if (!query && !categories.length) {
          throw siteFail(ERROR_CODES.BAD_INPUT, 'Provide --query and/or --categories for intel digest');
        }
        const perSource = Math.max(1, Math.min(25, Number(args.limit) || 5));
        const errors = [];
        let arxivItems = [];
        let hnItems = [];
        let githubItems = [];
        let windowLabel = null;
        let arxivTotal = null;

        const jobs = [
          (async () => {
            try {
              const out = await fetchArxivBatch({
                query,
                categories,
                days: args.days,
                limit: perSource,
                sortBy: args.days ? 'submittedDate' : 'relevance',
              }, ctx);
              arxivItems = out.items;
              arxivTotal = out.totalResults;
              if (out.dateWindow) windowLabel = `${out.dateWindow.fromDate}..${out.dateWindow.toDate} (UTC)`;
            } catch (err) {
              const c = classifySiteError(err);
              errors.push({ source: 'arxiv', code: c.code, message: c.safeMessage, disposition: c.disposition });
            }
          })(),
          (async () => {
            try {
              hnItems = await fetchHnBatch({
                query: query || categories.join(' '),
                feed: args.hnFeed || 'top',
                limit: perSource,
                minPoints: args.minPoints || 0,
              }, ctx);
            } catch (err) {
              const c = classifySiteError(err);
              errors.push({ source: 'hackernews', code: c.code, message: c.safeMessage, disposition: c.disposition });
            }
          })(),
        ];

        if (args.includeGithub && query) {
          jobs.push((async () => {
            try {
              githubItems = await fetchGithubBatch({ query, limit: Math.min(perSource, 10) }, ctx);
            } catch (err) {
              const c = classifySiteError(err);
              errors.push({ source: 'github', code: c.code, message: c.safeMessage, disposition: c.disposition });
            }
          })());
        }

        await Promise.all(jobs);

        const combined = dedupeItems([...arxivItems, ...hnItems, ...githubItems]);
        if (!combined.length && errors.length) {
          const primary = errors[0];
          throw siteFail(
            primary.code,
            `All intel sources failed (${errors.map((e) => `${e.source}:${e.code}`).join(', ')})`,
            { disposition: primary.disposition },
          );
        }

        const generatedAt = new Date().toISOString().replace('.000Z', 'Z');
        const topic = query || categories.join(', ');
        const briefMarkdown = buildBriefMarkdown({
          topic,
          generatedAt,
          arxivItems,
          hnItems,
          githubItems,
          errors,
          windowLabel,
        });

        return {
          backend: 'intel-aggregator',
          items: combined,
          meta: {
            partial: errors.length > 0,
            digest: {
              generated_at: generatedAt,
              topic,
              window: windowLabel,
              sources: args.includeGithub && query ? ['arxiv', 'hackernews', 'github'] : ['arxiv', 'hackernews'],
              counts: {
                arxiv: arxivItems.length,
                arxiv_total_matches: arxivTotal,
                hackernews: hnItems.length,
                github: githubItems.length,
                total_deduped: combined.length,
                errors: errors.length,
              },
              arxiv: arxivItems,
              hackernews: hnItems,
              github: githubItems,
              errors,
            },
            brief_markdown: briefMarkdown,
          },
        };
      },
    },
    {
      name: 'arxiv-recent',
      description: 'Track recent arXiv submissions by category and optional day window',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'categories', type: 'string', required: true, help: 'Comma-separated arXiv categories (e.g. cs.AI,cs.LG)' },
        { name: 'query', type: 'string', required: false, help: 'Optional keyword filter' },
        { name: 'days', type: 'int', required: false, help: 'Lookback window in UTC days (1-365)' },
        { name: 'limit', type: 'int', default: 10, help: 'Max papers (1-50)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const out = await fetchArxivBatch({
          query: args.query || '',
          categories: args.categories,
          days: args.days,
          limit: args.limit,
          sortBy: 'submittedDate',
        }, ctx);
        const generatedAt = new Date().toISOString().replace('.000Z', 'Z');
        const briefMarkdown = buildBriefMarkdown({
          topic: args.categories,
          generatedAt,
          arxivItems: out.items,
          hnItems: [],
          githubItems: [],
          errors: [],
          windowLabel: out.dateWindow ? `${out.dateWindow.fromDate}..${out.dateWindow.toDate} (UTC)` : null,
        });
        return {
          backend: 'arxiv-atom',
          items: out.items,
          meta: {
            total_matches: out.totalResults,
            search_query: out.searchQuery,
            window: out.dateWindow,
            brief_markdown: briefMarkdown,
          },
        };
      },
    },
    {
      name: 'hn-brief',
      description: 'Fetch a filtered Hacker News briefing (top/best/new or Algolia keyword search)',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: false, help: 'Optional search keyword' },
        { name: 'feed', type: 'string', default: 'top', choices: ['top', 'best', 'new'], help: 'Feed when query is omitted' },
        { name: 'minPoints', type: 'int', default: 0, help: 'Minimum points filter' },
        { name: 'limit', type: 'int', default: 10, help: 'Max stories (1-30)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const items = await fetchHnBatch({
          query: args.query,
          feed: args.feed,
          minPoints: args.minPoints,
          limit: args.limit,
        }, ctx);
        const generatedAt = new Date().toISOString().replace('.000Z', 'Z');
        const briefMarkdown = buildBriefMarkdown({
          topic: args.query || `Hacker News ${args.feed || 'top'}`,
          generatedAt,
          arxivItems: [],
          hnItems: items,
          githubItems: [],
          errors: [],
          windowLabel: null,
        });
        return {
          backend: args.query ? 'hn-algolia' : 'hn-firebase',
          items,
          meta: {
            count: items.length,
            brief_markdown: briefMarkdown,
          },
        };
      },
    },
  ],
};
