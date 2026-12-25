'use strict';

/**
 * Generic web page reader, offline HTML extractor, and public web search adapter.
 *
 * Combines:
 * - OpenCLI (`clis/web/read.js`, `src/browser/article-extract.ts`, Apache-2.0)
 * - Agent-Reach (`agent_reach/channels/web.py`, MIT)
 *
 * Anti-bot / CAPTCHA gates are surfaced honestly as PLATFORM_BLOCKED without bypass.
 */

const fs = require('node:fs');
const path = require('node:path');
const { ERROR_CODES, makeItem, siteFail } = require('../errors');
const { decodeHtmlEntities, stripTags } = require('../html');

const DDG_HTML_SEARCH = 'https://html.duckduckgo.com/html/';
const SPA_MIN_MARKDOWN_CHARS = 100;

function unwrapDdgRedirect(rawHref) {
  const href = String(rawHref || '').trim();
  if (!href) return null;
  try {
    const parsed = new URL(href.startsWith('//') ? `https:${href}` : href, 'https://duckduckgo.com');
    const uddg = parsed.searchParams.get('uddg');
    if (uddg) return uddg;
    return parsed.toString();
  } catch {
    return href;
  }
}

function parseDuckDuckGoResults(html, limit) {
  const src = String(html || '');
  const items = [];
  const blockRe = /<a\b[^>]*class\s*=\s*["'][^"']*\bresult__a\b[^"']*["'][^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = blockRe.exec(src)) !== null && items.length < limit) {
    const href = unwrapDdgRedirect(decodeHtmlEntities(m[1] ?? m[2] ?? ''));
    const title = decodeHtmlEntities(stripTags(m[3])).replace(/\s+/g, ' ').trim();
    if (!title || !href) continue;

    // Look ahead briefly for matching result snippet in the same card.
    const tail = src.slice(m.index, m.index + 1600);
    const snippetMatch = tail.match(/<(?:a|div)\b[^>]*class\s*=\s*["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div)>/i);
    const snippet = snippetMatch ? decodeHtmlEntities(stripTags(snippetMatch[1])).replace(/\s+/g, ' ').trim() : null;

    items.push(makeItem({
      title,
      url: href,
      text: snippet || null,
      raw: { engine: 'duckduckgo-html', rank: items.length + 1 },
    }));
  }
  return items;
}

function looksLikeSpaShell(html, markdown) {
  const mdLen = String(markdown || '').trim().length;
  if (mdLen >= SPA_MIN_MARKDOWN_CHARS) return false;
  return /<script\b/i.test(String(html || '')) && /(id\s*=\s*["'](?:root|app|__next|__nuxt)["']|enable javascript)/i.test(String(html || ''));
}

async function readWebUrl(rawUrl, mode, ctx) {
  const cleanUrl = ctx.assertPublicHttpUrl(rawUrl);
  const effectiveMode = String(mode || ctx.mode || 'auto').toLowerCase();
  if (!['auto', 'direct', 'browser'].includes(effectiveMode)) {
    throw siteFail(ERROR_CODES.BAD_INPUT, `Invalid read mode "${effectiveMode}" (expected auto|direct|browser)`);
  }

  if (effectiveMode === 'browser') {
    const pageData = await ctx.browser.extractPage(cleanUrl, { timeoutMs: ctx.timeoutMs });
    return {
      backend: 'cdp-browser',
      strategy: 'cookie',
      items: [
        makeItem({
          title: pageData.title,
          url: pageData.url,
          author: pageData.author,
          publishedAt: pageData.published_at,
          text: pageData.markdown || pageData.text,
          raw: { source: pageData.source },
        }),
      ],
    };
  }

  const res = await ctx.http.fetchPublic(cleanUrl, { timeoutMs: ctx.timeoutMs });
  const blocked = ctx.detectChallengeOrBlock(res.url, res.text, res.status);
  if (blocked) {
    throw siteFail(ERROR_CODES.PLATFORM_BLOCKED, blocked.message, { status: res.status });
  }
  const authWall = ctx.detectAuthWall ? ctx.detectAuthWall(res.url, res.text, res.status) : null;
  if (authWall) {
    throw siteFail(ERROR_CODES.NEED_LOGIN, authWall.message, {
      status: res.status,
      hint: 'AUTH_REQUIRED: Open this page manually in your dedicated browser (--scene chrome) and log in before retrying.',
    });
  }

  const ct = String(res.contentType || '').toLowerCase();
  if (ct.includes('application/json') || ct.includes('text/plain') || ct.includes('text/markdown')) {
    return {
      backend: 'direct-http',
      strategy: 'public',
      items: [
        makeItem({
          title: null,
          url: res.url,
          text: res.text.trim(),
          raw: { contentType: res.contentType, source: 'raw-text' },
        }),
      ],
    };
  }

  const extracted = ctx.html.extractArticleFromHtml(res.text, { url: res.url });
  const isSpa = looksLikeSpaShell(res.text, extracted.markdown);

  if (effectiveMode === 'auto' && isSpa && ctx.browser && ctx.browser.isConfigured()) {
    const pageData = await ctx.browser.extractPage(res.url, { timeoutMs: ctx.timeoutMs });
    return {
      backend: 'cdp-browser',
      strategy: 'cookie',
      items: [
        makeItem({
          title: pageData.title || extracted.title,
          url: pageData.url || res.url,
          author: pageData.author || extracted.author,
          publishedAt: pageData.published_at || extracted.published_at,
          text: pageData.markdown || pageData.text,
          raw: { source: pageData.source, fallbackFrom: 'spa-shell' },
        }),
      ],
    };
  }

  return {
    backend: 'direct-http',
    strategy: 'public',
    items: [
      makeItem({
        title: extracted.title,
        url: res.url,
        author: extracted.author,
        publishedAt: extracted.published_at,
        text: extracted.markdown || extracted.description,
        raw: {
          source: extracted.source,
          description: extracted.description,
          contentType: res.contentType,
        },
      }),
    ],
    ...(isSpa ? { meta: { warning: 'Page appears to require JavaScript rendering; retry with --mode browser and a dedicated --scene profile.' } } : {}),
  };
}

module.exports = {
  site: 'web',
  title: 'Generic Web Reader',
  description: 'Read any public HTTP(S) page as Markdown (direct HTTP or background CDP browser fallback), extract offline HTML, or run public search.',
  strategy: 'public',
  domains: ['*'],
  routePriority: -100,
  sourceAttribution: 'Adapted from OpenCLI (Apache-2.0) & Agent-Reach (MIT)',
  canHandle() {
    return true;
  },
  async handleUrl(url, ctx) {
    return { ...(await readWebUrl(url, ctx.mode, ctx)), command: 'read' };
  },
  commands: [
    {
      name: 'read',
      description: 'Fetch a web page and extract clean Markdown content',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'url', type: 'string', required: true, help: 'Public http(s) URL to read' },
        { name: 'mode', type: 'string', default: 'auto', choices: ['auto', 'direct', 'browser'], help: 'auto|direct|browser (browser reuses agent-pilot background CDP tab)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run web read --url https://example.com',
      run: (args, ctx) => readWebUrl(args.url, args.mode, ctx),
    },
    {
      name: 'extract',
      description: 'Extract main article Markdown offline from an HTML string or local file',
      access: 'read',
      strategy: 'local',
      args: [
        { name: 'html', type: 'string', required: false, help: 'Raw HTML content' },
        { name: 'file', type: 'string', required: false, help: 'Local HTML file path' },
        { name: 'url', type: 'string', required: false, help: 'Optional base URL for resolving relative links' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        let html = args.html;
        if (!html && args.file) {
          const resolved = path.resolve(args.file);
          if (!fs.existsSync(resolved)) {
            throw siteFail(ERROR_CODES.NOT_FOUND, `HTML file not found: ${resolved}`);
          }
          html = fs.readFileSync(resolved, 'utf8');
        }
        if (!html) {
          throw siteFail(ERROR_CODES.BAD_INPUT, 'Provide either --html or --file');
        }
        const extracted = ctx.html.extractArticleFromHtml(html, { url: args.url });
        return {
          backend: 'local-html',
          items: [
            makeItem({
              title: extracted.title,
              url: args.url || null,
              author: extracted.author,
              publishedAt: extracted.published_at,
              text: extracted.markdown,
              raw: { source: extracted.source, description: extracted.description },
            }),
          ],
        };
      },
    },
    {
      name: 'search',
      description: 'Search the public web via DuckDuckGo HTML (zero API key; stops honestly on verification challenges)',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: true, help: 'Search keywords' },
        { name: 'limit', type: 'int', default: 5, help: 'Max results (1-20)' },
      ],
      columns: ['title', 'url', 'text'],
      async run(args, ctx) {
        const capped = Math.max(1, Math.min(20, Number(args.limit) || 5));
        const target = `${DDG_HTML_SEARCH}?q=${encodeURIComponent(args.query)}`;
        const res = await ctx.http.fetchPublic(target, { timeoutMs: ctx.timeoutMs });
        const blocked = ctx.detectChallengeOrBlock(res.url, res.text, res.status);
        if (blocked) {
          throw siteFail(ERROR_CODES.PLATFORM_BLOCKED, blocked.message, { status: res.status });
        }
        const items = parseDuckDuckGoResults(res.text, capped);
        if (!items.length) {
          throw siteFail(ERROR_CODES.UPSTREAM_BROKEN, 'No recognizable web search results returned');
        }
        return { backend: 'duckduckgo-html', items };
      },
    },
  ],
};
