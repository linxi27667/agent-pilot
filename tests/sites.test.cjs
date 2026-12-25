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

test('URL SSRF guards reject private/loopback/metadata/credential/non-http URLs and allow public URLs', () => {
  const blocked = [
    'http://localhost/admin',
    'http://127.0.0.1:9222/json/list',
    'http://127.1/secret',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://10.0.0.1/internal',
    'http://172.16.5.4/',
    'http://192.168.1.10/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'http://metadata.google.internal/',
    'http://printer.local/',
    'http://intranet/',
    'https://user:pass@example.com/private',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://example.com\\evil',
  ];
  for (const url of blocked) {
    assert.throws(() => sites.assertPublicHttpUrl(url), (err) => err.code === 'SSRF_BLOCKED', `Expected SSRF_BLOCKED for ${url}`);
  }
  assert.equal(sites.assertPublicHttpUrl('https://example.com/article?id=1'), 'https://example.com/article?id=1');
  assert.equal(sites.assertPublicHttpUrl('example.com/docs'), 'https://example.com/docs');
  assert.equal(sites.hostMatches('https://sub.github.com/a/b', 'github.com'), true);
  assert.equal(sites.hostMatches('https://github.com.evil.test/', 'github.com'), false);
  assert.equal(sites.hostMatches('https://github.com@evil.test/', 'github.com'), false);
});

test('scrubUrlCredentials redacts embedded credentials and sensitive query keys', () => {
  const cleaned = sites.scrubUrlCredentials('https://alice:s3cr3t@api.example.com/v1?token=abc123&page=2&api_key=xyz');
  assert.equal(cleaned, 'https://[redacted]:[redacted]@api.example.com/v1?token=[redacted]&page=2&api_key=[redacted]');
});

test('http.fetchPublic validates redirect hops, enforces size caps, and classifies 404/429/401', async () => {
  await assert.rejects(
    () => sites.http.fetchPublic('https://public.example/start', {
      fetchImpl: async () => makeResponse('', { status: 302, headers: { location: 'http://127.0.0.1:8080/internal' } }),
    }),
    (err) => err.code === 'SSRF_BLOCKED',
  );

  await assert.rejects(
    () => sites.http.fetchPublic('https://public.example/big', {
      maxBytes: 1024,
      fetchImpl: async () => makeResponse('x'.repeat(2048)),
    }),
    (err) => err.code === 'UPSTREAM_BROKEN',
  );

  await assert.rejects(
    () => sites.http.fetchPublic('https://public.example/missing', {
      fetchImpl: async () => makeResponse('nope', { status: 404 }),
    }),
    (err) => err.code === 'NOT_FOUND',
  );

  await assert.rejects(
    () => sites.http.fetchPublic('https://public.example/limit', {
      fetchImpl: async () => makeResponse('slow down', { status: 429, headers: { 'retry-after': '12' } }),
    }),
    (err) => err.code === 'RATE_LIMITED' && err.retryAfterSeconds === 12 && err.disposition.retry === 'unsafe',
  );

  await assert.rejects(
    () => sites.http.fetchPublic('https://public.example/gh-limit', {
      fetchImpl: async () => makeResponse('quota', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
    }),
    (err) => err.code === 'RATE_LIMITED',
  );

  const followed = await sites.http.fetchPublic('https://public.example/old', {
    fetchImpl: async (url) => {
      if (url.endsWith('/old')) return makeResponse('', { status: 301, headers: { location: '/new' } });
      return makeResponse('hello world', { status: 200, headers: { 'content-type': 'text/plain' } });
    },
  });
  assert.equal(followed.url, 'https://public.example/new');
  assert.equal(followed.text, 'hello world');
});

test('HTML article extractor strips noise and converts headings, lists, links, tables, and code to Markdown', () => {
  const sampleHtml = `<!doctype html>
  <html>
    <head>
      <title>Ignored Site Title</title>
      <meta property="og:title" content="Deep Dive: Node 22 &amp; CDP" />
      <meta name="author" content="Linxi" />
      <meta property="article:published_time" content="2026-12-25T00:00:00Z" />
    </head>
    <body>
      <nav><a href="/home">Home</a></nav>
      <article>
        <h1>Deep Dive: Node 22 &amp; CDP</h1>
        <p>Read the <a href="/guide/start">getting started guide</a> and inspect <strong>safe</strong> defaults.</p>
        <ul><li>First item</li><li>Second item</li></ul>
        <pre><code class="language-js">const x = 1 &lt; 2;</code></pre>
        <table><tr><th>Key</th><th>Val</th></tr><tr><td>mode</td><td>read</td></tr></table>
        <script>window.__secret = 1;</script>
        <p>Extra paragraph ensuring article text passes the minimum heuristic threshold cleanly for extraction.</p>
      </article>
      <footer>Copyright 2026</footer>
    </body>
  </html>`;

  const extracted = sites.html.extractArticleFromHtml(sampleHtml, { url: 'https://docs.example/posts/1' });
  assert.equal(extracted.title, 'Deep Dive: Node 22 & CDP');
  assert.equal(extracted.author, 'Linxi');
  assert.equal(extracted.published_at, '2026-12-25T00:00:00Z');
  assert.equal(extracted.source, 'article');
  assert.ok(extracted.markdown.includes('# Deep Dive: Node 22 & CDP'));
  assert.ok(extracted.markdown.includes('[getting started guide](https://docs.example/guide/start)'));
  assert.ok(extracted.markdown.includes('**safe**'));
  assert.ok(extracted.markdown.includes('- First item'));
  assert.ok(extracted.markdown.includes('```js\nconst x = 1 < 2;\n```'));
  assert.ok(extracted.markdown.includes('| mode | read |'));
  assert.ok(!extracted.markdown.includes('__secret'));
  assert.ok(!extracted.markdown.includes('Copyright 2026'));
});

test('Feed parser handles RSS 2.0, Atom 1.0, and JSON Feed 1.1 offline', () => {
  const rss = `<?xml version="1.0"?>
  <rss version="2.0" xmlns:dc="http://purl.org/dc/elements/1.1/">
    <channel>
      <title>Demo RSS</title><link>https://blog.example/</link>
      <item>
        <title><![CDATA[Hello & RSS]]></title>
        <link>https://blog.example/1</link>
        <dc:creator>Alice</dc:creator>
        <pubDate>Fri, 25 Dec 2026 08:00:00 GMT</pubDate>
        <description><![CDATA[<p>Body <b>one</b></p>]]></description>
      </item>
    </channel>
  </rss>`;
  const r1 = sites.feed.parseFeed(rss, { limit: 5 });
  assert.equal(r1.format, 'rss2');
  assert.equal(r1.feedTitle, 'Demo RSS');
  assert.equal(r1.items.length, 1);
  assert.equal(r1.items[0].title, 'Hello & RSS');
  assert.equal(r1.items[0].author, 'Alice');
  assert.ok(r1.items[0].text.includes('**one**'));

  const atom = `<?xml version="1.0"?>
  <feed xmlns="http://www.w3.org/2005/Atom">
    <title>Demo Atom</title>
    <entry>
      <title>Atom Entry</title>
      <id>tag:example,2026:1</id>
      <link rel="alternate" href="https://atom.example/posts/1"/>
      <author><name>Bob</name></author>
      <updated>2026-12-25T01:00:00Z</updated>
      <summary>Short summary</summary>
    </entry>
  </feed>`;
  const r2 = sites.feed.parseFeed(atom);
  assert.equal(r2.format, 'atom');
  assert.equal(r2.items[0].url, 'https://atom.example/posts/1');
  assert.equal(r2.items[0].author, 'Bob');

  const jsonFeed = JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'Demo JSON',
    items: [{ id: '1', title: 'JSON Item', url: 'https://json.example/1', content_text: 'Clean body', authors: [{ name: 'Carol' }] }],
  });
  const r3 = sites.feed.parseFeed(jsonFeed);
  assert.equal(r3.format, 'json-feed');
  assert.equal(r3.items[0].author, 'Carol');
  assert.equal(r3.items[0].text, 'Clean body');
});

test('Anti-bot and challenge pages stop honestly with PLATFORM_BLOCKED', async () => {
  const cfEnv = await sites.fetchUrl('https://news.example/story', {
    fetchImpl: async () => makeResponse('<title>Just a moment...</title><div>Performing security verification</div>', { status: 200 }),
  });
  assert.equal(cfEnv.ok, false);
  assert.equal(cfEnv.error.code, 'PLATFORM_BLOCKED');
  assert.equal(cfEnv.error.disposition.retry, 'unsafe');

  const redditEnv = await sites.fetchUrl('https://www.reddit.com/r/node/comments/abc/test', {
    fetchImpl: async () => makeResponse("You've been blocked by network security. To continue, log in to your Reddit account", { status: 200 }),
  });
  assert.equal(redditEnv.ok, false);
  assert.equal(redditEnv.error.code, 'PLATFORM_BLOCKED');
});

test('Built-in adapters validate cleanly and run offline with injected fetchImpl', async () => {
  const check = sites.checkAdapters(undefined, { includeUserDir: false });
  assert.equal(check.ok, true);
  assert.ok(check.total >= 7);

  const mockFetch = async (url) => {
    if (url === 'https://api.github.com/repos/openai/demo') {
      return makeResponse({ full_name: 'openai/demo', html_url: 'https://github.com/openai/demo', owner: { login: 'openai' }, description: 'Demo repo', stargazers_count: 42, license: { spdx_id: 'MIT' } });
    }
    if (url === 'https://api.github.com/repos/openai/demo/readme') {
      return makeResponse('# Demo README');
    }
    if (url.includes('/repos/openai/demo/releases')) {
      return makeResponse([{ name: 'v1.0.0', tag_name: 'v1.0.0', html_url: 'https://github.com/openai/demo/releases/tag/v1.0.0', body: 'Initial release', author: { login: 'openai' } }]);
    }
    if (url.includes('/repos/openai/demo/issues/7/comments')) {
      return makeResponse([{ user: { login: 'reviewer' }, body: 'Looks good' }]);
    }
    if (url.includes('/repos/openai/demo/issues/7')) {
      return makeResponse({ number: 7, title: 'Bug report', html_url: 'https://github.com/openai/demo/issues/7', user: { login: 'alice' }, body: 'Repro steps', state: 'open', labels: [{ name: 'bug' }], comments: 1 });
    }
    if (url === 'https://hacker-news.firebaseio.com/v0/topstories.json') {
      return makeResponse([101, 102]);
    }
    if (url === 'https://hacker-news.firebaseio.com/v0/item/101.json') {
      return makeResponse({ id: 101, title: 'HN Story', url: 'https://story.example', by: 'pg', time: 1735000000, score: 99, descendants: 12 });
    }
    if (url === 'https://hacker-news.firebaseio.com/v0/item/102.json') {
      return makeResponse({ id: 102, deleted: true });
    }
    if (url.startsWith('https://hn.algolia.com/api/v1/search')) {
      return makeResponse({ hits: [{ objectID: '202', title: 'Algolia Hit', url: 'https://hit.example', author: 'bob', points: 55, num_comments: 3 }] });
    }
    if (url.includes('v2ex.com/api/topics/show.json?id=1000')) {
      return makeResponse([{ id: 1000, title: 'V2EX Topic', url: 'https://www.v2ex.com/t/1000', member: { username: 'Livid' }, content: 'First post', node: { name: 'v2ex' }, created: 1735000000 }]);
    }
    if (url.includes('v2ex.com/api/replies/show.json?topic_id=1000')) {
      return makeResponse([{ member: { username: 'dev' }, content: 'Nice!' }]);
    }
    if (url.startsWith('https://developer.mozilla.org/api/v1/search')) {
      return makeResponse({ documents: [{ title: 'AbortController', slug: 'Web/API/AbortController', locale: 'en-US', mdn_url: '/en-US/docs/Web/API/AbortController', summary: 'Signals abort.' }] });
    }
    if (url === 'https://registry.npmjs.org/ws') {
      return makeResponse({ name: 'ws', description: 'Simple WebSocket', 'dist-tags': { latest: '8.18.0' }, versions: { '8.18.0': { license: 'MIT', dependencies: {} } }, time: { '8.18.0': '2025-01-01T00:00:00Z' } });
    }
    if (url.startsWith('https://export.arxiv.org/api/query')) {
      return makeResponse('<feed xmlns="http://www.w3.org/2005/Atom"><title>arXiv</title><entry><title>Paper One</title><id>http://arxiv.org/abs/1234</id><author><name>Researcher</name></author><summary>Abstract</summary></entry></feed>');
    }
    if (url.startsWith('https://html.duckduckgo.com/html/')) {
      return makeResponse('<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdoc">Example Doc</a><a class="result__snippet">Helpful snippet</a>');
    }
    throw new Error(`Unexpected mock URL: ${url}`);
  };

  const ghRepo = await sites.runAdapterCommand('github', 'repo', { target: 'openai/demo' }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(ghRepo.ok, true);
  assert.equal(ghRepo.items[0].text, '# Demo README');
  assert.equal(ghRepo.items[0].raw.stars, 42);

  const ghIssueUrl = await sites.fetchUrl('https://github.com/openai/demo/issues/7', { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(ghIssueUrl.ok, true);
  assert.equal(ghIssueUrl.site, 'github');
  assert.ok(ghIssueUrl.items[0].text.includes('@reviewer: Looks good'));

  const ghRel = await sites.runAdapterCommand('github', 'releases', { target: 'openai/demo', limit: 3 }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(ghRel.ok, true);
  assert.equal(ghRel.items[0].raw.tag_name, 'v1.0.0');

  const hnTop = await sites.runAdapterCommand('hackernews', 'top', { limit: 2 }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(hnTop.ok, true);
  assert.equal(hnTop.items.length, 1);
  assert.equal(hnTop.items[0].title, 'HN Story');

  const hnSearch = await sites.runAdapterCommand('hackernews', 'search', { query: 'cdp', limit: 1 }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(hnSearch.ok, true);
  assert.equal(hnSearch.backend, 'hn-algolia');

  const v2exUrl = await sites.fetchUrl('https://www.v2ex.com/t/1000', { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(v2exUrl.ok, true);
  assert.equal(v2exUrl.site, 'v2ex');
  assert.ok(v2exUrl.items[0].text.includes('@dev: Nice!'));

  const mdn = await sites.runAdapterCommand('docs', 'mdn', { query: 'AbortController' }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(mdn.ok, true);
  assert.equal(mdn.items[0].url, 'https://developer.mozilla.org/en-US/docs/Web/API/AbortController');

  const npmPkg = await sites.runAdapterCommand('docs', 'npm', { package: 'ws' }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(npmPkg.ok, true);
  assert.equal(npmPkg.items[0].raw.latest, '8.18.0');

  const arxiv = await sites.runAdapterCommand('docs', 'arxiv', { query: 'agent' }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(arxiv.ok, true);
  assert.equal(arxiv.items[0].title, 'Paper One');

  const webSearch = await sites.runAdapterCommand('web', 'search', { query: 'agent-pilot', limit: 3 }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(webSearch.ok, true);
  assert.equal(webSearch.items[0].url, 'https://example.com/doc');
  assert.equal(webSearch.items[0].text, 'Helpful snippet');
});

test('browserBridge and web auto fallback reuse background read-only CDP leases without focus stealing', async () => {
  const captured = [];
  const fakeCdp = {
    resolveConfig: () => ({ strict: true, profile: 'p', browser: 'chrome', proxy: 'direct', port: 9234, attachExisting: false }),
    identity: { verify: async () => true },
    waitForDomSettled: async () => ({ settled: true }),
    withLeasedTarget: async (_criteria, opts, fn) => {
      captured.push({ kind: 'withLeasedTarget', opts });
      return fn({
        evalChecked: async () => ({
          url: 'https://portal.example/dashboard',
          title: 'Logged-In Dashboard',
          author: '',
          publishedAt: '',
          source: 'main',
          html: '<h1>Dashboard</h1><p>Welcome back, account metrics loaded dynamically.</p>',
          text: 'Dashboard Welcome back, account metrics loaded dynamically.',
        }),
      });
    },
    withDedicatedTab: async (opts, fn) => {
      captured.push({ kind: 'withDedicatedTab', opts });
      return fn({
        evalChecked: async () => ({
          url: 'https://spa.example/app',
          title: 'SPA Rendered',
          source: 'main',
          html: '<h1>Loaded SPA</h1><p>Content hydrated by JS runtime.</p>',
          text: 'Loaded SPA Content hydrated by JS runtime.',
        }),
      });
    },
  };

  // Authenticated session-example prefers existing tab and stays read-only + background.
  const authRes = await sites.runAdapterCommand(
    'session-example',
    'read',
    { url: 'https://portal.example/dashboard' },
    { cdp: fakeCdp, includeUserDir: false },
  );
  assert.equal(authRes.ok, true);
  assert.equal(authRes.backend, 'cdp-browser');
  assert.equal(authRes.items[0].title, 'Logged-In Dashboard');
  assert.equal(captured[0].kind, 'withLeasedTarget');
  assert.equal(captured[0].opts.readOnly, true);
  assert.equal(captured[0].opts.background, true);
  assert.equal(captured[0].opts.activate, 'never');
  assert.equal(captured[0].opts.keepOpen, true);
  assert.equal(captured[0].opts.closeOnExit, false);

  // web auto falls back from SPA shell HTML to background CDP extraction.
  const spaRes = await sites.fetchUrl('https://spa.example/app', {
    cdp: fakeCdp,
    includeUserDir: false,
    fetchImpl: async () => makeResponse('<html><body><div id="root"></div><script src="/app.js"></script></body></html>', {
      headers: { 'content-type': 'text/html' },
    }),
  });
  assert.equal(spaRes.ok, true);
  assert.equal(spaRes.backend, 'cdp-browser');
  assert.equal(spaRes.items[0].raw.fallbackFrom, 'spa-shell');
});

test('scaffold creates valid pluggable adapters and CLI/MCP enforce read-only guardrails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pilot-sites-'));
  const repoRoot = path.resolve(__dirname, '..');
  const agentCli = path.join(repoRoot, 'cli', 'agent.cjs');
  try {
    // CLI site scaffold blocked without --write
    const blocked = spawnSync(process.execPath, [agentCli, 'site', 'scaffold', 'demo-news', '--out-dir', tmpDir], { encoding: 'utf8' });
    assert.equal(blocked.status, 1);
    const blockedJson = JSON.parse(blocked.stdout);
    assert.equal(blockedJson.error.code, 'READ_ONLY_BLOCKED');

    // CLI site scaffold succeeds with --write
    const ok = spawnSync(process.execPath, [
      agentCli, '--write', 'site', 'scaffold', 'demo-news',
      '--domain', 'news.example', '--strategy', 'public', '--out-dir', tmpDir, '--with-test',
    ], { encoding: 'utf8' });
    assert.equal(ok.status, 0);
    const okJson = JSON.parse(ok.stdout);
    assert.equal(okJson.ok, true);
    assert.ok(fs.existsSync(okJson.data.filePath));
    assert.ok(fs.existsSync(okJson.data.testPath));

    // site check validates the generated adapter cleanly
    const check = spawnSync(process.execPath, [agentCli, 'site', 'check', 'demo-news', '--sites-dir', tmpDir], { encoding: 'utf8' });
    assert.equal(check.status, 0);
    const checkJson = JSON.parse(check.stdout);
    assert.equal(checkJson.data.ok, true);
    assert.equal(checkJson.data.results[0].origin, 'user');

    // Offline HTML extraction through CLI
    const htmlFile = path.join(tmpDir, 'sample.html');
    fs.writeFileSync(htmlFile, '<html><head><title>Offline Page</title></head><body><article><h1>Hello Offline</h1><p>This sample body text is long enough to trigger article extraction cleanly.</p></article></body></html>', 'utf8');
    const cliExtract = spawnSync(process.execPath, [agentCli, 'site', 'run', 'web', 'extract', '--file', htmlFile], { encoding: 'utf8' });
    assert.equal(cliExtract.status, 0);
    const extractJson = JSON.parse(cliExtract.stdout);
    assert.equal(extractJson.data.ok, true);
    assert.equal(extractJson.data.items[0].title, 'Offline Page');

    // MCP site_list works read-only; site_scaffold blocked read-only; site_run works offline for web/extract
    const roMcp = createMcpDispatcher({ readOnly: true });
    const listRes = await roMcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'site_list', arguments: { sitesDir: tmpDir } } });
    assert.equal(listRes.result.isError, false);
    assert.ok(listRes.result.structuredContent.data.adapters.some((a) => a.site === 'demo-news'));

    const scaffoldBlocked = await roMcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'site_scaffold', arguments: { site: 'blocked-site', outDir: tmpDir } } });
    assert.equal(scaffoldBlocked.result.isError, true);
    assert.equal(scaffoldBlocked.result.structuredContent.error.code, 'READ_ONLY_BLOCKED');

    const mcpRun = await roMcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'site_run', arguments: { site: 'web', command: 'extract', args: { html: '<article><h1>MCP</h1><p>Long enough body content for offline MCP extraction testing inside unit suite.</p></article>' } } },
    });
    assert.equal(mcpRun.result.isError, false);
    assert.equal(mcpRun.result.structuredContent.data.items[0].title, 'MCP');

    // Writable MCP allows site_scaffold
    const rwMcp = createMcpDispatcher({ readOnly: false });
    const scaffoldOk = await rwMcp.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'site_scaffold', arguments: { site: 'auth-portal', strategy: 'cookie', domain: 'portal.example', outDir: tmpDir } } });
    assert.equal(scaffoldOk.result.isError, false);
    assert.equal(scaffoldOk.result.structuredContent.data.strategy, 'cookie');
    const authCheck = sites.checkAdapters('auth-portal', { sitesDir: tmpDir });
    assert.equal(authCheck.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
