'use strict';

/**
 * One-command generator for new pluggable site adapters.
 *
 * Mirrors OpenCLI's `opencli adapter init` workflow while targeting agent-pilot's
 * zero-dependency CommonJS adapter contract and background CDP session pool.
 *
 * Supports template presets:
 * - `default`: strategy-matched minimal starter (`public`, `cookie`, or `ui`)
 * - `chrome-session`: reusable logged-in Chrome/Edge DOM extractor with URL
 *   auto-routing (`canHandle` / `handleUrl`) and honest block/auth stopping
 * - `api-in-page`: reusable logged-in Chrome/Edge same-origin GET JSON API
 *   adapter (zero cookie export, matches OpenCLI cookie API migration flow)
 */

const fs = require('node:fs');
const path = require('node:path');
const { ERROR_CODES, siteFail } = require('./errors');
const { defaultUserSitesDir, STRATEGIES } = require('./registry');

const TEMPLATE_PRESETS = Object.freeze(['default', 'public-registry', 'chrome-session', 'api-in-page']);

const TEMPLATE_NOTES = {
  public: 'Public API / HTTP adapter (zero browser overhead, runs in read-only mode via ctx.http).',
  'public-registry': 'Public paginated JSON registry / feed HTTP adapter using ctx.registry (SSRF-guarded, bounded pages, read-only).',
  cookie: 'Authenticated read-only adapter reusing agent-pilot\'s leased background CDP browser tab.',
  ui: 'DOM/UI extraction adapter reusing agent-pilot\'s leased background CDP browser tab (prefer read-only evalChecked/snapshot).',
};

function assertSafeSlug(value, label) {
  const s = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,48}$/.test(s)) {
    throw siteFail(ERROR_CODES.BAD_INPUT, `Invalid ${label} "${value}" (use lowercase letters, digits, "-" or "_")`);
  }
  return s;
}

function buildPublicTemplate({ site, title, desc, domainLine, domain, command }) {
  return `'use strict';

/**
 * Site adapter: ${site}
 * Mode: ${TEMPLATE_NOTES.public}
 *
 * Migrated from or inspired by OpenCLI? Add attribution in sourceAttribution below.
 */

module.exports = {
  site: ${JSON.stringify(site)},
  title: ${JSON.stringify(title)},
  description: ${JSON.stringify(desc)},
  strategy: 'public',
  domains: ${domainLine},
  requiresAuth: false,
  sourceAttribution: null,
  commands: [
    {
      name: ${JSON.stringify(command)},
      description: 'Read structured items from ${site}',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: false, help: 'Optional keyword or target ID' },
        { name: 'limit', type: 'int', default: 10, help: 'Maximum items to return' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const targetUrl = ${domain ? `'https://${domain}'` : "'https://example.com'"};
        const res = await ctx.http.fetchPublic(targetUrl, { timeoutMs: ctx.timeoutMs });
        const blocked = ctx.detectChallengeOrBlock(res.url, res.text, res.status);
        if (blocked) {
          const err = new Error(blocked.message);
          err.code = 'PLATFORM_BLOCKED';
          throw err;
        }
        const article = ctx.html.extractArticleFromHtml(res.text, { url: res.url });
        return {
          backend: 'direct-http',
          items: [
            ctx.makeItem({
              title: article.title,
              url: res.url,
              author: article.author,
              publishedAt: article.published_at,
              text: article.markdown,
              raw: { source: article.source, query: args.query || null, limit: args.limit },
            }),
          ],
        };
      },
    },
  ],
};
`;
}

function buildChromeSessionTemplate({ site, title, desc, domainLine, domain, command, strategy }) {
  const defaultOrigin = domain ? `https://${domain}` : 'https://example.com';
  return `'use strict';

/**
 * Site adapter: ${site} (template: chrome-session)
 * Mode: ${TEMPLATE_NOTES[strategy] || TEMPLATE_NOTES.cookie}
 *
 * Reuses an already logged-in Chrome/Edge tab via agent-pilot's background CDP lease:
 *   node cli/agent.cjs --scene chrome site run ${site} ${command} --url ${defaultOrigin}/...
 *   node cli/agent.cjs --scene chrome site fetch ${defaultOrigin}/...
 *
 * Security rules:
 * - Never store passwords, cookies, or tokens in this file.
 * - Keep read commands strictly read-only and background (no focus stealing).
 * - Stop immediately on verification gates (PLATFORM_BLOCKED) or login walls (NEED_LOGIN / AUTH_REQUIRED).
 */

module.exports = {
  site: ${JSON.stringify(site)},
  title: ${JSON.stringify(title)},
  description: ${JSON.stringify(desc)},
  strategy: ${JSON.stringify(strategy)},
  domains: ${domainLine},
  requiresAuth: ${strategy === 'cookie' ? 'true' : 'false'},
  routePriority: 15,
  sourceAttribution: null,
  canHandle(url) {
    ${domain
      ? `try {
      const host = new URL(String(url || '')).hostname.toLowerCase();
      return host === ${JSON.stringify(domain)} || host.endsWith('.' + ${JSON.stringify(domain)});
    } catch {
      return false;
    }`
      : 'return false;'}
  },
  async handleUrl(url, ctx) {
    const pageData = await ctx.browser.extractPage(url, {
      timeoutMs: ctx.timeoutMs,
      preferExistingTab: true,
    });
    return {
      command: ${JSON.stringify(command)},
      backend: 'cdp-browser',
      items: [
        ctx.makeItem({
          title: pageData.title,
          url: pageData.url || url,
          author: pageData.author,
          publishedAt: pageData.published_at,
          text: pageData.markdown || pageData.text,
          raw: { source: pageData.source },
        }),
      ],
    };
  },
  commands: [
    {
      name: ${JSON.stringify(command)},
      description: 'Read ${site} page via leased background Chrome/Edge CDP tab',
      access: 'read',
      strategy: ${JSON.stringify(strategy)},
      args: [
        { name: 'url', type: 'string', required: ${domain ? 'false' : 'true'}, help: 'Target page URL' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const targetUrl = args.url || ${JSON.stringify(defaultOrigin)};
        const pageData = await ctx.browser.extractPage(targetUrl, {
          timeoutMs: ctx.timeoutMs,
          preferExistingTab: true,
        });
        return {
          backend: 'cdp-browser',
          items: [
            ctx.makeItem({
              title: pageData.title,
              url: pageData.url || targetUrl,
              author: pageData.author,
              publishedAt: pageData.published_at,
              text: pageData.markdown || pageData.text,
              raw: { source: pageData.source },
            }),
          ],
        };
      },
    },
  ],
};
`;
}

function buildApiInPageTemplate({ site, title, desc, domainLine, domain, command, strategy }) {
  const defaultOrigin = domain ? `https://${domain}` : 'https://example.com';
  return `'use strict';

/**
 * Site adapter: ${site} (template: api-in-page)
 * Mode: Same-origin read-only GET JSON API executed inside a logged-in Chrome/Edge tab.
 *
 * OpenCLI migration mapping:
 *   - Replace \`apiGet(page, path, opts)\` with \`ctx.browser.fetchJsonInPage(originUrl, apiUrl)\`
 *   - Zero cookie/token export; \`fetchJsonInPage\` automatically enforces same-origin GET
 *     and maps HTTP 401/403 -> NEED_LOGIN, HTTP 412/captcha -> PLATFORM_BLOCKED, HTTP 429 -> RATE_LIMITED.
 *
 * Usage:
 *   node cli/agent.cjs --scene chrome site run ${site} ${command} --apiPath /api/v1/items
 */

module.exports = {
  site: ${JSON.stringify(site)},
  title: ${JSON.stringify(title)},
  description: ${JSON.stringify(desc)},
  strategy: ${JSON.stringify(strategy)},
  domains: ${domainLine},
  requiresAuth: true,
  sourceAttribution: null,
  commands: [
    {
      name: ${JSON.stringify(command)},
      description: 'Read same-origin JSON API inside logged-in Chrome/Edge tab (no cookie export)',
      access: 'read',
      strategy: ${JSON.stringify(strategy)},
      args: [
        { name: 'originUrl', type: 'string', default: ${JSON.stringify(defaultOrigin)}, help: 'Logged-in site origin URL' },
        { name: 'apiPath', type: 'string', default: '/api/items', help: 'Same-origin API path or full URL' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const originUrl = args.originUrl || ${JSON.stringify(defaultOrigin)};
        const apiUrl = new URL(args.apiPath || '/api/items', originUrl).toString();
        const res = await ctx.browser.fetchJsonInPage(originUrl, apiUrl, {
          timeoutMs: ctx.timeoutMs,
          preferExistingTab: true,
        });
        const rows = Array.isArray(res.data?.items)
          ? res.data.items
          : (Array.isArray(res.data?.data) ? res.data.data : [res.data]);
        return {
          backend: 'cdp-browser-json',
          items: rows.slice(0, 50).map((row) => ctx.makeItem({
            title: row?.title || row?.name || null,
            url: row?.url || res.url,
            author: row?.author?.name || row?.author || null,
            publishedAt: row?.published_at || row?.created_at || null,
            text: row?.summary || row?.text || JSON.stringify(row).slice(0, 1000),
            raw: row,
          })),
        };
      },
    },
  ],
};
`;
}

function buildPublicRegistryTemplate({ site, title, desc, domainLine, domain, command }) {
  const defaultEndpoint = domain ? `https://${domain}/api/items` : 'https://api.example.com/v1/items';
  return `'use strict';

/**
 * Site adapter: ${site} (template: public-registry)
 * Mode: ${TEMPLATE_NOTES['public-registry']}
 *
 * Uses agent-pilot's built-in ctx.registry.fetchPublicRegistry helper:
 * - Strict SSRF protection on base URL, redirects, and pagination links
 * - Bounded multi-page pagination (maxPages)
 * - Honest RATE_LIMITED (HTTP 429 / Retry-After) propagation without blind retries
 */

module.exports = {
  site: ${JSON.stringify(site)},
  title: ${JSON.stringify(title)},
  description: ${JSON.stringify(desc)},
  strategy: 'public',
  domains: ${domainLine},
  requiresAuth: false,
  sourceAttribution: null,
  commands: [
    {
      name: ${JSON.stringify(command)},
      description: 'Query public read-only JSON registry records from ${site}',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: false, help: 'Optional search keyword' },
        { name: 'maxPages', type: 'int', default: 1, help: 'Max pages to fetch (1-20)' },
        { name: 'limit', type: 'int', default: 20, help: 'Maximum items to return' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        return ctx.registry.fetchPublicRegistry({
          baseUrl: ${JSON.stringify(defaultEndpoint)},
          query: args.query ? { q: args.query, limit: args.limit } : { limit: args.limit },
          itemsPath: 'items',
          nextPath: 'next',
          maxPages: args.maxPages,
          limit: args.limit,
          timeoutMs: ctx.timeoutMs,
          allowPrivate: ctx.allowPrivate,
          fetchImpl: ctx.fetchImpl,
          signal: ctx.signal,
        });
      },
    },
  ],
};
`;
}

function buildStandaloneAdapterTemplate(opts) {
  const title = opts.site.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const desc = opts.description || `${title} ${opts.command} adapter`;
  const domainLine = opts.domain ? JSON.stringify([opts.domain]) : '[]';
  const preset = opts.template || 'default';
  const shared = { ...opts, title, desc, domainLine };

  if (preset === 'public-registry') {
    return buildPublicRegistryTemplate(shared);
  }
  if (preset === 'api-in-page') {
    return buildApiInPageTemplate({ ...shared, strategy: opts.strategy === 'public' ? 'cookie' : opts.strategy });
  }
  if (preset === 'chrome-session' || opts.strategy !== 'public') {
    return buildChromeSessionTemplate({ ...shared, strategy: opts.strategy === 'public' ? 'cookie' : opts.strategy });
  }
  return buildPublicTemplate(shared);
}

function scaffoldAdapter(options = {}) {
  const site = assertSafeSlug(options.site, 'site');
  const command = assertSafeSlug(options.command || 'read', 'command');
  const strategy = String(options.strategy || 'public').trim().toLowerCase();
  if (!STRATEGIES.includes(strategy) || strategy === 'local' || strategy === 'intercept') {
    throw siteFail(ERROR_CODES.BAD_INPUT, `Unsupported scaffold strategy "${strategy}" (use public|cookie|ui)`);
  }
  const template = String(options.template || 'default').trim().toLowerCase();
  if (!TEMPLATE_PRESETS.includes(template)) {
    throw siteFail(ERROR_CODES.BAD_INPUT, `Unsupported scaffold template "${template}" (use ${TEMPLATE_PRESETS.join('|')})`);
  }
  const effectiveStrategy = (template === 'chrome-session' || template === 'api-in-page') && strategy === 'public'
    ? 'cookie'
    : strategy;
  const domain = options.domain ? String(options.domain).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '') : '';
  const description = options.description ? String(options.description).trim() : '';
  const outDir = path.resolve(options.outDir || defaultUserSitesDir());
  const outPath = path.join(outDir, `${site}.js`);
  const force = Boolean(options.force);

  if (fs.existsSync(outPath) && !force) {
    throw siteFail(ERROR_CODES.BAD_INPUT, `Adapter file already exists: ${outPath} (pass --force to overwrite)`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const content = buildStandaloneAdapterTemplate({ site, domain, command, strategy: effectiveStrategy, template, description });
  fs.writeFileSync(outPath, content, 'utf8');

  let testPath = null;
  if (options.withTest) {
    testPath = path.join(outDir, `${site}.test.cjs`);
    if (fs.existsSync(testPath) && !force) {
      throw siteFail(ERROR_CODES.BAD_INPUT, `Test file already exists: ${testPath} (pass --force to overwrite)`);
    }
    const conformancePath = path.resolve(__dirname, 'conformance.js');
    const testContent = `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const adapter = require('./${site}.js');
const { auditAdapterContract } = require(${JSON.stringify(conformancePath)});

test('${site} adapter passes agent-pilot static contract audit', () => {
  assert.equal(adapter.site, ${JSON.stringify(site)});
  assert.ok(Array.isArray(adapter.commands) && adapter.commands.length >= 1);
  const report = auditAdapterContract(adapter, { sourceText: '' });
  assert.equal(report.ok, true, report.errors.join('; '));
});
`;
    fs.writeFileSync(testPath, testContent, 'utf8');
  }

  return {
    site,
    command,
    strategy: effectiveStrategy,
    template,
    domain: domain || null,
    filePath: outPath,
    testPath,
    nextSteps: [
      `Edit ${outPath} to customize extraction/API mapping.`,
      `Validate contract with: node cli/agent.cjs site doctor ${site}`,
      `Run static check with: node cli/agent.cjs site check ${site}`,
      effectiveStrategy === 'public'
        ? `Run with: node cli/agent.cjs site run ${site} ${command}`
        : `Run with: node cli/agent.cjs --scene chrome site run ${site} ${command}`,
    ],
  };
}

module.exports = {
  TEMPLATE_PRESETS,
  scaffoldAdapter,
  buildStandaloneAdapterTemplate,
};
