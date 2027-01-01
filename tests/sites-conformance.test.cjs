'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const sites = require('../lib/sites');
const { createMcpDispatcher } = require('../lib/automation/mcpServer');

function makeResponse(body, { status = 200, headers = {} } = {}) {
  const hdr = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    status,
    headers: {
      get: (name) => hdr.get(String(name || '').toLowerCase()) ?? null,
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

test('conformance suite passes strictly across all built-in adapters including registry', () => {
  const suite = sites.runConformanceSuite({ includeUserDir: false, strict: true });
  assert.equal(suite.ok, true, JSON.stringify(suite.adapters.filter((a) => !a.strictOk), null, 2));
  assert.ok(suite.summary.total >= 10);
  assert.equal(suite.summary.failed, 0);
  assert.equal(suite.summary.warningCount, 0);
  const names = suite.adapters.map((a) => a.site);
  assert.ok(names.includes('registry'));
  assert.ok(names.includes('feed'));
  assert.ok(names.includes('github'));
});

test('static safety scanner catches hardcoded credentials, private URLs, routing mismatch, and exec smells', () => {
  const leakySource = `
    const hdr = { Authorization: "Bearer super_secret_token_1234567890" };
    const url = "http://127.0.0.1:9222/json/list";
    const cp = require('child_process');
  `;
  const badAdapter = {
    site: 'bad-demo',
    title: '',
    description: '',
    strategy: 'public',
    canHandle: () => true,
    // Intentionally missing handleUrl
    commands: [
      {
        name: 'mutate',
        description: '',
        access: 'write',
        strategy: 'public',
        run: async () => ({ items: [] }),
      },
    ],
  };

  const report = sites.auditAdapterContract(badAdapter, { sourceText: leakySource });
  assert.equal(report.ok, false);
  assert.equal(report.strictOk, false);
  assert.ok(report.errors.some((e) => e.includes('routing-symmetry')));
  assert.ok(report.errors.some((e) => e.includes('hardcoded-bearer')));
  assert.ok(report.errors.some((e) => e.includes('private-host-literal')));
  assert.ok(report.warnings.some((w) => w.includes('read-only')));
  assert.ok(report.warnings.some((w) => w.includes('dynamic-exec')));
});

test('publicRegistry.fetchPublicRegistry supports bounded pagination, TTL cache, SSRF guard, and 429 propagation', async () => {
  let calls = 0;
  const mockFetch = async (url) => {
    calls += 1;
    if (url === 'https://registry.example.org/api/items?q=rust') {
      return makeResponse({
        total: 3,
        next: '/api/items?q=rust&page=2',
        data: {
          items: [
            { name: 'pkg-a', html_url: 'https://registry.example.org/pkg-a', description: 'First crate', updated_at: '2026-12-20T00:00:00Z' },
            { name: 'pkg-b', html_url: 'https://registry.example.org/pkg-b', description: 'Second crate', updated_at: '2026-12-21T00:00:00Z' },
          ],
        },
      });
    }
    if (url === 'https://registry.example.org/api/items?q=rust&page=2') {
      return makeResponse({
        total: 3,
        next: null,
        data: {
          items: [
            { name: 'pkg-c', html_url: 'https://registry.example.org/pkg-c', description: 'Third crate', updated_at: '2026-12-22T00:00:00Z' },
          ],
        },
      });
    }
    return makeResponse('not found', { status: 404 });
  };

  const cache = sites.createMemoryCache({ maxEntries: 16, defaultTtlMs: 30_000 });
  let clock = 1_000_000;
  const first = await sites.fetchPublicRegistry({
    baseUrl: 'https://registry.example.org/api/items',
    query: { q: 'rust' },
    itemsPath: 'data.items',
    nextPath: 'next',
    maxPages: 3,
    limit: 10,
    cache,
    cacheTtlMs: 30_000,
    nowMs: () => clock,
    fetchImpl: mockFetch,
  });

  assert.equal(calls, 2);
  assert.equal(first.items.length, 3);
  assert.equal(first.items[0].title, 'pkg-a');
  assert.equal(first.meta.pagesFetched, 2);
  assert.equal(first.meta.cacheHit, false);

  // Second call within TTL hits memory cache with zero network requests
  clock += 5_000;
  const second = await sites.fetchPublicRegistry({
    baseUrl: 'https://registry.example.org/api/items',
    query: { q: 'rust' },
    itemsPath: 'data.items',
    nextPath: 'next',
    maxPages: 3,
    limit: 10,
    cache,
    cacheTtlMs: 30_000,
    nowMs: () => clock,
    fetchImpl: mockFetch,
  });
  assert.equal(calls, 2);
  assert.equal(second.items.length, 3);
  assert.equal(second.meta.cacheHit, true);

  // Cross-origin pagination link is refused with SSRF_BLOCKED
  await assert.rejects(
    () => sites.fetchPublicRegistry({
      baseUrl: 'https://registry.example.org/api/items',
      itemsPath: 'items',
      nextPath: 'next',
      maxPages: 2,
      fetchImpl: async () => makeResponse({ items: [{ name: 'x' }], next: 'https://evil.example.net/steal' }),
    }),
    (err) => err.code === 'SSRF_BLOCKED',
  );

  // Rate limit propagates honestly with retryAfterSeconds and unsafe retry disposition
  await assert.rejects(
    () => sites.fetchPublicRegistry({
      baseUrl: 'https://registry.example.org/api/items',
      fetchImpl: async () => makeResponse('slow down', { status: 429, headers: { 'retry-after': '42' } }),
    }),
    (err) => err.code === 'RATE_LIMITED' && err.retryAfterSeconds === 42 && err.disposition.retry === 'unsafe',
  );
});

test('publicRegistry.fetchFeedsBatch merges RSS 2.0, Atom 1.0, and JSON Feed 1.1 with dedupe and partial-failure transparency', async () => {
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Alpha RSS</title><link>https://alpha.example.org</link>
      <item>
        <title>Shared Release Note</title>
        <link>https://alpha.example.org/posts/shared</link>
        <author>Alice</author>
        <pubDate>Tue, 29 Dec 2026 10:00:00 GMT</pubDate>
        <description><![CDATA[<p>RSS body</p>]]></description>
      </item>
      <item>
        <title>Older RSS Item</title>
        <link>https://alpha.example.org/posts/older</link>
        <pubDate>Mon, 28 Dec 2026 08:00:00 GMT</pubDate>
      </item>
    </channel></rss>`;

  const atomXml = `<?xml version="1.0" encoding="utf-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <title>Beta Atom</title>
      <entry>
        <title>Shared Release Note Duplicate</title>
        <link rel="alternate" href="https://alpha.example.org/posts/shared/" />
        <updated>2026-12-29T10:00:00Z</updated>
        <summary>Duplicate URL should dedupe</summary>
      </entry>
      <entry>
        <title>Newest Atom Entry</title>
        <link rel="alternate" href="https://beta.example.org/atom-new" />
        <author><name>Bob</name></author>
        <updated>2026-12-30T12:00:00Z</updated>
        <summary>Fresh Atom news</summary>
      </entry>
    </feed>`;

  const jsonFeed = JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'Gamma JSON Feed',
    home_page_url: 'https://gamma.example.org',
    items: [
      {
        id: 'g-1',
        title: 'JSON Feed Item',
        url: 'https://gamma.example.org/item-1',
        date_published: '2026-12-29T18:00:00Z',
        content_text: 'Structured JSON feed content',
      },
    ],
  });

  const mockFetch = async (url) => {
    if (url.includes('alpha.example.org')) return makeResponse(rssXml, { headers: { 'content-type': 'application/rss+xml' } });
    if (url.includes('beta.example.org')) return makeResponse(atomXml, { headers: { 'content-type': 'application/atom+xml' } });
    if (url.includes('gamma.example.org')) return makeResponse(jsonFeed, { headers: { 'content-type': 'application/feed+json' } });
    if (url.includes('down.example.org')) return makeResponse('rate limit', { status: 429, headers: { 'retry-after': '10' } });
    return makeResponse('missing', { status: 404 });
  };

  const res = await sites.fetchFeedsBatch(
    [
      'https://alpha.example.org/rss.xml',
      'https://beta.example.org/atom.xml',
      'https://gamma.example.org/feed.json',
      'https://down.example.org/rss.xml',
    ],
    { limitPerFeed: 10, maxTotal: 10, fetchImpl: mockFetch },
  );

  assert.equal(res.meta.requestedFeeds, 4);
  assert.equal(res.meta.succeededFeeds, 3);
  assert.equal(res.meta.failedFeeds, 1);
  assert.equal(res.meta.errors[0].code, 'RATE_LIMITED');
  assert.equal(res.meta.dedupedFrom, 5);
  // 5 raw items - 1 duplicate URL = 4 unique items, sorted newest-first
  assert.equal(res.items.length, 4);
  assert.equal(res.items[0].title, 'Newest Atom Entry');
  assert.equal(res.items[1].title, 'JSON Feed Item');
  assert.equal(res.items[3].title, 'Older RSS Item');
});

test('built-in registry adapter (crates, pypi, query, feeds, URL routing) passes runtime contract probes', async () => {
  const mockFetch = async (url) => {
    if (url.startsWith('https://crates.io/api/v1/crates?')) {
      return makeResponse({
        crates: [
          { name: 'serde', max_stable_version: '1.0.228', downloads: 999999, updated_at: '2026-12-20T00:00:00Z', description: 'Serialization framework' },
        ],
        meta: { total: 1 },
      });
    }
    if (url === 'https://pypi.org/pypi/httpx/json') {
      return makeResponse({
        info: {
          name: 'httpx',
          version: '0.28.1',
          author: 'Tom Christie',
          summary: 'The next generation HTTP client.',
          package_url: 'https://pypi.org/project/httpx/',
          license: 'BSD-3-Clause',
        },
      });
    }
    if (url === 'https://open.example.org/catalog.json') {
      return makeResponse({
        entries: [
          { title: 'Open Spec 1', url: 'https://open.example.org/spec/1', summary: 'First entry' },
        ],
      });
    }
    return makeResponse('not found', { status: 404 });
  };

  const cratesContract = await sites.verifyAdapterRuntimeContract('registry', {
    command: 'crates',
    args: { query: 'serde', limit: 5 },
    includeUserDir: false,
    fetchImpl: mockFetch,
  });
  assert.equal(cratesContract.ok, true, cratesContract.errors.join('; '));

  const queryContract = await sites.verifyAdapterRuntimeContract('registry', {
    command: 'query',
    args: { url: 'https://open.example.org/catalog.json', itemsPath: 'entries', limit: 5 },
    includeUserDir: false,
    probeSsrf: true,
    fetchImpl: mockFetch,
  });
  assert.equal(queryContract.ok, true, queryContract.errors.join('; '));
  assert.ok(queryContract.probes.some((p) => p.id === 'ssrf-loopback-guard' && p.ok));
  assert.ok(queryContract.probes.some((p) => p.id === 'rate-limit-429' && p.ok));

  const pypiEnv = await sites.runAdapterCommand('registry', 'pypi', { package: 'httpx' }, {
    includeUserDir: false,
    fetchImpl: mockFetch,
  });
  assert.equal(pypiEnv.ok, true);
  assert.equal(pypiEnv.items[0].title, 'httpx@0.28.1');

  const routed = await sites.fetchUrl('https://pypi.org/project/httpx/', {
    includeUserDir: false,
    fetchImpl: mockFetch,
  });
  assert.equal(routed.ok, true);
  assert.equal(routed.site, 'registry');
  assert.equal(routed.command, 'pypi');
});

test('CLI site scaffold --template public-registry --with-test, site doctor, and MCP site_doctor work end-to-end', async () => {
  const repoRoot = path.resolve(__dirname, '..');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abb-site-conformance-'));
  try {
    const scaffoldRes = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, 'cli', 'agent.cjs'),
        '--write',
        'site',
        'scaffold',
        'open-catalog',
        '--template',
        'public-registry',
        '--domain',
        'catalog.example.org',
        '--out-dir',
        tmpDir,
        '--with-test',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.equal(scaffoldRes.status, 0, scaffoldRes.stdout + scaffoldRes.stderr);
    const scaffoldJson = JSON.parse(scaffoldRes.stdout);
    assert.equal(scaffoldJson.ok, true);
    assert.equal(scaffoldJson.data.template, 'public-registry');
    assert.ok(fs.existsSync(scaffoldJson.data.filePath));
    assert.ok(fs.existsSync(scaffoldJson.data.testPath));

    // Run the scaffolded conformance test file itself!
    const generatedTest = spawnSync(process.execPath, ['--test', scaffoldJson.data.testPath], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(generatedTest.status, 0, generatedTest.stdout + generatedTest.stderr);

    // Run CLI `site doctor` against the newly scaffolded adapter
    const doctorRes = spawnSync(
      process.execPath,
      [
        path.join(repoRoot, 'cli', 'agent.cjs'),
        'site',
        'doctor',
        'open-catalog',
        '--sites-dir',
        tmpDir,
        '--strict',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    assert.equal(doctorRes.status, 0, doctorRes.stdout + doctorRes.stderr);
    const doctorJson = JSON.parse(doctorRes.stdout);
    assert.equal(doctorJson.ok, true);
    assert.equal(doctorJson.data.ok, true);
    assert.equal(doctorJson.data.conformance.summary.passed, 1);
    assert.equal(doctorJson.data.securityInvariants.ssrfGuardEnabled, true);

    // Verify MCP `site_doctor` tool
    const mcp = createMcpDispatcher({ readOnly: true });
    const mcpDoc = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'site_doctor', arguments: { site: 'open-catalog', sitesDir: tmpDir, strict: true } },
    });
    assert.equal(mcpDoc.result.isError, false);
    assert.equal(mcpDoc.result.structuredContent.data.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
