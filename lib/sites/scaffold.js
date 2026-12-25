'use strict';

/**
 * One-command generator for new pluggable site adapters.
 *
 * Mirrors OpenCLI's `opencli adapter init` workflow while targeting agent-pilot's
 * zero-dependency CommonJS adapter contract and background CDP session pool.
 */

const fs = require('node:fs');
const path = require('node:path');
const { ERROR_CODES, siteFail } = require('./errors');
const { defaultUserSitesDir, STRATEGIES } = require('./registry');

const TEMPLATE_NOTES = {
  public: 'Public API / HTTP adapter (zero browser overhead, runs in read-only mode via ctx.http).',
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

function buildAdapterTemplate({ site, domain, command, strategy, description }) {
  const title = site.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  const desc = description || `${title} ${command} adapter`;
  const note = TEMPLATE_NOTES[strategy] || TEMPLATE_NOTES.public;
  const domainLine = domain ? JSON.stringify([domain]) : '[]';

  if (strategy === 'public') {
    return `'use strict';

/**
 * Site adapter: ${site}
 * Mode: ${note}
 *
 * Migrated from or inspired by OpenCLI? Add attribution in sourceAttribution below.
 */

const { makeItem } = require('agent-pilot/lib/sites/errors');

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
        const article = ctx.html.extractArticleFromHtml(res.text, { url: res.url });
        return {
          backend: 'direct-http',
          items: [
            makeItem({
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

  return `'use strict';

/**
 * Site adapter: ${site}
 * Mode: ${note}
 *
 * Security rules:
 * - Never store passwords, cookies, or tokens in this file.
 * - Keep read commands strictly read-only and background (no focus stealing).
 * - Stop immediately on captcha/verification pages (PLATFORM_BLOCKED).
 */

module.exports = {
  site: ${JSON.stringify(site)},
  title: ${JSON.stringify(title)},
  description: ${JSON.stringify(desc)},
  strategy: ${JSON.stringify(strategy)},
  domains: ${domainLine},
  requiresAuth: ${strategy === 'cookie' ? 'true' : 'false'},
  sourceAttribution: null,
  commands: [
    {
      name: ${JSON.stringify(command)},
      description: 'Read ${site} page via leased background CDP browser tab',
      access: 'read',
      strategy: ${JSON.stringify(strategy)},
      args: [
        { name: 'url', type: 'string', required: ${domain ? 'false' : 'true'}, help: 'Target page URL' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const targetUrl = args.url || ${domain ? `'https://${domain}'` : "''"};
        const pageData = await ctx.browser.extractPage(targetUrl, {
          timeoutMs: ctx.timeoutMs,
          // Reuse an open logged-in tab matching the site origin without activating it.
          preferExistingTab: true,
        });
        return {
          backend: 'cdp-browser',
          items: [
            {
              title: pageData.title || null,
              url: pageData.url || targetUrl,
              author: pageData.author || null,
              published_at: pageData.published_at || null,
              text: pageData.markdown || pageData.text || null,
              raw: { source: pageData.source },
            },
          ],
        };
      },
    },
  ],
};
`;
}

function buildStandaloneAdapterTemplate(opts) {
  // Replace package-name require with relative-safe helper signature so user-dir adapters run directly without npm link.
  return buildAdapterTemplate(opts).replace(
    "const { makeItem } = require('agent-pilot/lib/sites/errors');\n\n",
    '',
  ).replace(
    'makeItem({',
    'ctx.makeItem({',
  );
}

function scaffoldAdapter(options = {}) {
  const site = assertSafeSlug(options.site, 'site');
  const command = assertSafeSlug(options.command || 'read', 'command');
  const strategy = String(options.strategy || 'public').trim().toLowerCase();
  if (!STRATEGIES.includes(strategy) || strategy === 'local' || strategy === 'intercept') {
    throw siteFail(ERROR_CODES.BAD_INPUT, `Unsupported scaffold strategy "${strategy}" (use public|cookie|ui)`);
  }
  const domain = options.domain ? String(options.domain).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '') : '';
  const description = options.description ? String(options.description).trim() : '';
  const outDir = path.resolve(options.outDir || defaultUserSitesDir());
  const outPath = path.join(outDir, `${site}.js`);
  const force = Boolean(options.force);

  if (fs.existsSync(outPath) && !force) {
    throw siteFail(ERROR_CODES.BAD_INPUT, `Adapter file already exists: ${outPath} (pass --force to overwrite)`);
  }

  fs.mkdirSync(outDir, { recursive: true });
  const content = buildStandaloneAdapterTemplate({ site, domain, command, strategy, description });
  fs.writeFileSync(outPath, content, 'utf8');

  let testPath = null;
  if (options.withTest) {
    testPath = path.join(outDir, `${site}.test.cjs`);
    if (fs.existsSync(testPath) && !force) {
      throw siteFail(ERROR_CODES.BAD_INPUT, `Test file already exists: ${testPath} (pass --force to overwrite)`);
    }
    const testContent = `'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const adapter = require('./${site}.js');

test('${site} adapter definition is valid', () => {
  assert.equal(adapter.site, ${JSON.stringify(site)});
  assert.ok(Array.isArray(adapter.commands) && adapter.commands.length >= 1);
});
`;
    fs.writeFileSync(testPath, testContent, 'utf8');
  }

  return {
    site,
    command,
    strategy,
    domain: domain || null,
    filePath: outPath,
    testPath,
    nextSteps: [
      `Edit ${outPath} to customize extraction/API mapping.`,
      `Validate with: node cli/agent.cjs site check ${site}`,
      `Run with: node cli/agent.cjs site run ${site} ${command}`,
    ],
  };
}

module.exports = {
  scaffoldAdapter,
  buildStandaloneAdapterTemplate,
};
