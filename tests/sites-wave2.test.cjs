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

test('Wave 2 built-in registry validates cleanly and includes bilibili & intel', () => {
  const check = sites.checkAdapters(undefined, { includeUserDir: false });
  assert.equal(check.ok, true);
  assert.ok(check.total >= 9);
  const names = check.results.map((r) => r.site);
  assert.ok(names.includes('bilibili'));
  assert.ok(names.includes('intel'));
  assert.ok(names.includes('github'));
  assert.ok(names.includes('session-example'));
});

test('Bilibili adapter supports video/page/b23.tv, user card, comments, subtitle metadata/cues, and hot', async () => {
  const mockFetch = async (url) => {
    if (url === 'https://b23.tv/AbCdEf1') {
      return makeResponse('', { status: 302, headers: { location: 'https://www.bilibili.com/video/BV1xx411c7mD/' } });
    }
    if (url.startsWith('https://api.bilibili.com/x/web-interface/view?bvid=BV1xx411c7mD')) {
      return makeResponse({
        code: 0,
        data: {
          bvid: 'BV1xx411c7mD',
          aid: 2,
          cid: 1001,
          title: 'Multi-part Demo Video',
          desc: 'Video description',
          pubdate: 1735000000,
          duration: 180,
          videos: 2,
          tname: 'Tech',
          pic: '//i0.hdslb.com/bfs/archive/demo.jpg',
          owner: { mid: 946974, name: 'TestUP', face: 'http://i0.hdslb.com/bfs/face/u.jpg' },
          stat: { view: 1000, danmaku: 50, reply: 20, like: 80, coin: 15, favorite: 30, share: 5 },
          rights: { pay: 0, ugc_pay: 0, ugc_pay_preview: 0 },
          pages: [
            { page: 1, cid: 1001, part: 'Intro', duration: 60 },
            { page: 2, cid: 1002, part: 'Deep Dive', duration: 120 },
          ],
          subtitle: {
            list: [{ lan: 'ai-zh', lan_doc: '中文(自动生成)', ai_type: 1, subtitle_url: '//aisubtitle.hdslb.com/bfs/ai_subtitle/secret?auth_key=TOPSECRET' }],
          },
        },
      });
    }
    if (url.startsWith('https://api.bilibili.com/x/web-interface/card?mid=946974')) {
      return makeResponse({
        code: 0,
        data: {
          card: {
            mid: '946974',
            name: 'TestUP',
            sign: 'Hardware & Firmware',
            fans: 50000,
            friend: 120,
            level_info: { current_level: 6 },
            face: '//i0.hdslb.com/bfs/face/u.jpg',
            Official: { title: 'Verified Creator' },
            vip: { status: 1 },
          },
          archive_count: 88,
          like_num: 12345,
        },
      });
    }
    if (url.startsWith('https://api.bilibili.com/x/relation/stat?vmid=946974')) {
      // Simulate secondary relation endpoint hitting HTTP 412 risk control -> should degrade gracefully.
      return makeResponse('blocked', { status: 412 });
    }
    if (url.startsWith('https://api.bilibili.com/x/v2/reply?oid=2')) {
      return makeResponse({
        code: 0,
        data: {
          page: { count: 12 },
          upper: { top: { rpid: 9001, ctime: 1735000100, like: 100, rcount: 4, member: { uname: 'TestUP', mid: 946974 }, content: { message: 'Pinned note' } } },
          replies: [
            { rpid: 9002, ctime: 1735000200, like: 42, rcount: 2, member: { uname: 'ViewerA', mid: 123 }, content: { message: 'Great explanation!' } },
          ],
        },
      });
    }
    if (url.startsWith('https://api.bilibili.com/x/v2/reply/reply?oid=2&type=1&root=9002')) {
      return makeResponse({
        code: 0,
        data: {
          replies: [
            { rpid: 9003, ctime: 1735000300, like: 5, rcount: 0, member: { uname: 'ViewerB', mid: 456 }, content: { message: 'Agreed!' } },
          ],
        },
      });
    }
    if (url.startsWith('https://api.bilibili.com/x/player/v2?bvid=BV1xx411c7mD&cid=1002')) {
      return makeResponse({
        code: 0,
        data: {
          need_login_subtitle: false,
          subtitle: {
            subtitles: [
              { lan: 'ai-zh', lan_doc: '中文(自动生成)', ai_type: 1, subtitle_url: '//aisubtitle.hdslb.com/bfs/sub.json?auth_key=HIDDEN' },
            ],
          },
        },
      });
    }
    if (url === 'https://aisubtitle.hdslb.com/bfs/sub.json?auth_key=HIDDEN') {
      return makeResponse({
        body: [
          { from: 0, to: 3.5, content: '欢迎来到深入讲解' },
          { from: 3.5, to: 8.0, content: '今天讲适配器架构' },
        ],
      });
    }
    if (url.startsWith('https://api.bilibili.com/x/web-interface/popular')) {
      return makeResponse({
        code: 0,
        data: {
          list: [{ bvid: 'BV1aa411c7mD', aid: 10, cid: 1, title: 'Trending #1', duration: 90, owner: { name: 'HotUP', mid: 7 }, stat: { view: 99999 }, rights: {} }],
        },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  // b23.tv short link + --page=2
  const vid = await sites.runAdapterCommand('bilibili', 'video', { target: 'https://b23.tv/AbCdEf1', page: 2 }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(vid.ok, true);
  assert.equal(vid.items[0].title, 'Deep Dive');
  assert.equal(vid.items[0].raw.cid, 1002);
  assert.equal(vid.items[0].raw.duration_sec, 120);
  assert.equal(vid.items[0].raw.thumbnail, 'https://i0.hdslb.com/bfs/archive/demo.jpg');
  assert.ok(!JSON.stringify(vid).includes('TOPSECRET'), 'Signed subtitle URL token must not leak');

  // URL auto-routing for space.bilibili.com/<mid> with graceful 412 degradation on secondary stat call
  const userEnv = await sites.fetchUrl('https://space.bilibili.com/946974', { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(userEnv.ok, true);
  assert.equal(userEnv.site, 'bilibili');
  assert.equal(userEnv.items[0].raw.fans, 50000);
  assert.equal(userEnv.items[0].raw.official, 'Verified Creator');

  // Comments: hot, pinned, and nested thread
  const hotC = await sites.runAdapterCommand('bilibili', 'comments', { target: 'BV1xx411c7mD', limit: 5 }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(hotC.ok, true);
  assert.equal(hotC.items[0].text, 'Great explanation!');
  const topC = await sites.runAdapterCommand('bilibili', 'comments', { target: 'BV1xx411c7mD', top: true }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(topC.ok, true);
  assert.equal(topC.items[0].text, 'Pinned note');
  const threadC = await sites.runAdapterCommand('bilibili', 'comments', { target: 'BV1xx411c7mD', parent: 9002 }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(threadC.ok, true);
  assert.equal(threadC.items[0].text, 'Agreed!');

  // Subtitle metadata without leaking signed URLs
  const subMeta = await sites.runAdapterCommand('bilibili', 'subtitle', { target: 'BV1xx411c7mD', page: 2 }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(subMeta.ok, true);
  assert.equal(subMeta.items[0].raw.tracks[0].has_url, true);
  assert.ok(!JSON.stringify(subMeta).includes('HIDDEN'), 'Raw signed subtitle URL must never be returned');

  // Subtitle with cues
  const subCues = await sites.runAdapterCommand('bilibili', 'subtitle', { target: 'BV1xx411c7mD', page: 2, includeCues: true }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(subCues.ok, true);
  assert.equal(subCues.items[0].raw.cue_count, 2);
  assert.ok(subCues.items[0].text.includes('今天讲适配器架构'));

  // Hot list
  const hot = await sites.runAdapterCommand('bilibili', 'hot', { limit: 5 }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(hot.ok, true);
  assert.equal(hot.items[0].title, 'Trending #1');
});

test('Bilibili honestly reports PLATFORM_BLOCKED, NEED_LOGIN (AUTH_REQUIRED), RATE_LIMITED, NOT_FOUND, and SSRF_BLOCKED', async () => {
  const err412 = await sites.runAdapterCommand('bilibili', 'video', { target: 'BV1xx411c7mD' }, {
    includeUserDir: false,
    fetchImpl: async () => makeResponse('<html>forbidden</html>', { status: 412 }),
  });
  assert.equal(err412.ok, false);
  assert.equal(err412.error.code, 'PLATFORM_BLOCKED');
  assert.equal(err412.error.disposition.retry, 'unsafe');

  const err352 = await sites.runAdapterCommand('bilibili', 'hot', { limit: 3 }, {
    includeUserDir: false,
    fetchImpl: async () => makeResponse({ code: -352, message: '风控校验失败' }),
  });
  assert.equal(err352.ok, false);
  assert.equal(err352.error.code, 'PLATFORM_BLOCKED');

  const errHtml = await sites.runAdapterCommand('bilibili', 'user', { target: '123' }, {
    includeUserDir: false,
    fetchImpl: async () => makeResponse('<html><title>验证码_哔哩哔哩</title></html>', { status: 200 }),
  });
  assert.equal(errHtml.ok, false);
  assert.equal(errHtml.error.code, 'PLATFORM_BLOCKED');

  const errLogin = await sites.runAdapterCommand('bilibili', 'comments', { target: 'BV1xx411c7mD' }, {
    includeUserDir: false,
    fetchImpl: async (url) => {
      if (url.includes('/view?')) return makeResponse({ code: 0, data: { aid: 2, bvid: 'BV1xx411c7mD' } });
      return makeResponse({ code: -101, message: '账号未登录' });
    },
  });
  assert.equal(errLogin.ok, false);
  assert.equal(errLogin.error.code, 'NEED_LOGIN');
  assert.ok(errLogin.error.hint.includes('AUTH_REQUIRED'));

  const errSubLogin = await sites.runAdapterCommand('bilibili', 'subtitle', { target: 'BV1xx411c7mD' }, {
    includeUserDir: false,
    fetchImpl: async (url) => {
      if (url.includes('/view?')) return makeResponse({ code: 0, data: { aid: 2, cid: 9, bvid: 'BV1xx411c7mD' } });
      return makeResponse({ code: 0, data: { need_login_subtitle: true, subtitle: { subtitles: [] } } });
    },
  });
  assert.equal(errSubLogin.ok, false);
  assert.equal(errSubLogin.error.code, 'NEED_LOGIN');

  const errRate = await sites.runAdapterCommand('bilibili', 'hot', { limit: 3 }, {
    includeUserDir: false,
    fetchImpl: async () => makeResponse({ code: -509, message: '请求过于频繁' }),
  });
  assert.equal(errRate.ok, false);
  assert.equal(errRate.error.code, 'RATE_LIMITED');

  const errNotFound = await sites.runAdapterCommand('bilibili', 'video', { target: 'BV1xx411c7mD' }, {
    includeUserDir: false,
    fetchImpl: async () => makeResponse({ code: -404, message: '啥都木有' }),
  });
  assert.equal(errNotFound.ok, false);
  assert.equal(errNotFound.error.code, 'NOT_FOUND');

  // SSRF guard on b23.tv redirect to localhost
  const errSsrf = await sites.runAdapterCommand('bilibili', 'video', { target: 'https://b23.tv/BadCode' }, {
    includeUserDir: false,
    fetchImpl: async () => makeResponse('', { status: 302, headers: { location: 'http://127.0.0.1:9222/json/list' } }),
  });
  assert.equal(errSsrf.ok, false);
  assert.equal(errSsrf.error.code, 'SSRF_BLOCKED');

  // SSRF guard on malicious subtitle_url
  const errSubSsrf = await sites.runAdapterCommand('bilibili', 'subtitle', { target: 'BV1xx411c7mD', includeCues: true }, {
    includeUserDir: false,
    fetchImpl: async (url) => {
      if (url.includes('/view?')) return makeResponse({ code: 0, data: { aid: 2, cid: 9, bvid: 'BV1xx411c7mD', duration: 60 } });
      return makeResponse({ code: 0, data: { subtitle: { subtitles: [{ lan: 'zh-CN', subtitle_url: 'http://169.254.169.254/latest/meta-data/' }] } } });
    },
  });
  assert.equal(errSubSsrf.ok, false);
  assert.equal(errSubSsrf.error.code, 'SSRF_BLOCKED');
});

test('GitHub health checkup & deep search qualifiers work with/without GITHUB_TOKEN without leaking token', async () => {
  const seenAuth = [];
  const seenUrls = [];
  const recentDate = new Date(Date.now() - 2 * 86400000).toISOString();
  const mockFetch = async (url, init) => {
    seenUrls.push(url);
    if (init?.headers?.Authorization) seenAuth.push(init.headers.Authorization);
    if (url === 'https://api.github.com/repos/linxi27667/agent-pilot') {
      return makeResponse({
        full_name: 'linxi27667/agent-pilot',
        html_url: 'https://github.com/linxi27667/agent-pilot',
        owner: { login: 'linxi27667' },
        description: 'AI-native browser CDP & Windows desktop bridge',
        stargazers_count: 120,
        forks_count: 18,
        open_issues_count: 3,
        language: 'JavaScript',
        default_branch: 'main',
        archived: false,
        disabled: false,
        pushed_at: recentDate,
        license: { spdx_id: 'MIT' },
      }, { headers: { 'x-ratelimit-remaining': '4999', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': '1799999999' } });
    }
    if (url.includes('/commits?')) {
      return makeResponse([
        { sha: '5fbdd61abcdef', html_url: 'https://github.com/linxi27667/agent-pilot/commit/5fbdd61', commit: { message: 'feat(sites): Wave 1\n\nDetails', author: { name: 'Linxi', date: recentDate } } },
      ]);
    }
    if (url.includes('/releases?')) {
      return makeResponse([
        { tag_name: 'v0.10.0', name: 'v0.10.0', prerelease: false, draft: false, published_at: recentDate, html_url: 'https://github.com/linxi27667/agent-pilot/releases/tag/v0.10.0', assets: [] },
      ]);
    }
    if (url.includes('/issues?state=open')) {
      return makeResponse([
        { number: 12, title: 'Add Bilibili adapter', comments: 1, updated_at: recentDate, html_url: 'https://github.com/linxi27667/agent-pilot/issues/12' },
        { number: 13, title: 'Wave 2 PR', comments: 0, updated_at: recentDate, html_url: 'https://github.com/linxi27667/agent-pilot/pull/13', pull_request: {} },
      ]);
    }
    if (url.startsWith('https://api.github.com/search/repositories?')) {
      return makeResponse({
        total_count: 1,
        items: [{ full_name: 'linxi27667/agent-pilot', html_url: 'https://github.com/linxi27667/agent-pilot', owner: { login: 'linxi27667' }, stargazers_count: 120, language: 'JavaScript', license: { spdx_id: 'MIT' } }],
      }, { headers: { 'x-ratelimit-remaining': '29', 'x-ratelimit-limit': '30' } });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  // With GITHUB_TOKEN env var
  const health = await sites.runAdapterCommand('github', 'health', { target: 'linxi27667/agent-pilot' }, {
    fetchImpl: mockFetch,
    env: { GITHUB_TOKEN: 'ghp_FAKE_TEST_TOKEN_DO_NOT_LEAK' },
    includeUserDir: false,
  });
  assert.equal(health.ok, true);
  assert.equal(health.meta.authenticated, true);
  assert.equal(health.meta.health_grade, 'A');
  assert.equal(health.meta.health_score, 100);
  assert.equal(health.items[0].raw.health.sampled_open_issues, 1);
  assert.equal(health.items[0].raw.health.sampled_open_prs, 1);
  assert.equal(health.items[0].raw.rate_limit.remaining, 4999);
  assert.ok(health.items[0].text.includes('# GitHub Health: linxi27667/agent-pilot'));
  assert.ok(health.items[0].text.includes('`5fbdd61` feat(sites): Wave 1'));
  assert.ok(seenAuth.every((a) => a === 'Bearer ghp_FAKE_TEST_TOKEN_DO_NOT_LEAK'));
  assert.ok(!JSON.stringify(health).includes('ghp_FAKE_TEST_TOKEN_DO_NOT_LEAK'));

  // Without token + deep search qualifiers
  const deepSearch = await sites.runAdapterCommand('github', 'search', {
    query: 'browser agent',
    sort: 'stars',
    order: 'desc',
    language: 'javascript',
    minStars: 50,
    license: 'mit',
    pushedAfter: '2026-01-01',
    excludeArchived: true,
    limit: 5,
  }, {
    fetchImpl: mockFetch,
    env: {},
    includeUserDir: false,
  });
  assert.equal(deepSearch.ok, true);
  assert.equal(deepSearch.meta.authenticated, false);
  assert.ok(deepSearch.meta.query_effective.includes('language:javascript'));
  assert.ok(deepSearch.meta.query_effective.includes('stars:>=50'));
  assert.ok(deepSearch.meta.query_effective.includes('license:mit'));
  assert.ok(deepSearch.meta.query_effective.includes('pushed:>=2026-01-01'));
  assert.ok(deepSearch.meta.query_effective.includes('archived:false'));
  assert.ok(seenUrls.some((u) => u.includes('sort=stars')));

  // Bad pushedAfter rejected cleanly
  const badDate = await sites.runAdapterCommand('github', 'search', { query: 'cdp', pushedAfter: 'not-a-date' }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(badDate.ok, false);
  assert.equal(badDate.error.code, 'BAD_INPUT');
});

test('HTML Markdown extractor preserves Chinese blog/Zhihu structure, code fences, GFM tables, lazy images, and redirect unwrap', () => {
  const zhihuHtml = `<!doctype html>
  <html>
    <head><title>Ignored</title></head>
    <body>
      <h1 class="Post-Title">深入理解 STM32 DMA 环形缓冲</h1>
      <div class="Post-RichTextContainer">
        <h2>一、核心架构 <a class="headerlink" href="#arch">¶</a></h2>
        <p>参考 <a href="https://link.zhihu.com/?target=https%3A%2F%2Fexample.com%2Fdocs%2Fdma">官方文档</a>，以及如下步骤：</p>
        <ol><li>分配双缓冲内存</li><li>配置 <code>DMA_SxCR</code> 寄存器</li></ol>
        <figure>
          <img src="data:image/svg+xml;utf8,<svg/>" data-actualsrc="https://pic1.zhimg.com/v2-abc.png" alt="" />
          <figcaption>DMA 环形缓冲区时序图</figcaption>
        </figure>
        <noscript><img src="https://pic2.zhimg.com/v2-noscript.png" alt="后备图" /></noscript>
        <div class="code-block-extension-header"><span>c</span><button>复制代码</button></div>
        <pre data-lang="markdown"><code><span class="hljs-ln-n">1</span>\`\`\`c
<span class="hljs-ln-n">2</span>int rx_head = 0;
<span class="hljs-ln-n">3</span>\`\`\`</code></pre>
        <table>
          <thead><tr><th>参数</th><th>说明</th></tr></thead>
          <tbody><tr><td>Mode</td><td>Circular | Normal<br/>默认循环</td></tr></tbody>
        </table>
      </div>
      <div class="RichContent-actions"><button>赞同 999</button></div>
    </body>
  </html>`;

  const extracted = sites.html.extractArticleFromHtml(zhihuHtml, { url: 'https://zhuanlan.zhihu.com/p/123456' });
  assert.equal(extracted.title, '深入理解 STM32 DMA 环形缓冲');
  assert.equal(extracted.source, 'zhihu-article');
  assert.ok(extracted.markdown.includes('## 一、核心架构'));
  assert.ok(!extracted.markdown.includes('¶'));
  assert.ok(extracted.markdown.includes('[官方文档](https://example.com/docs/dma)'));
  assert.ok(extracted.markdown.includes('1. 分配双缓冲内存'));
  assert.ok(extracted.markdown.includes('2. 配置 `DMA_SxCR` 寄存器'));
  assert.ok(extracted.markdown.includes('![DMA 环形缓冲区时序图](https://pic1.zhimg.com/v2-abc.png)'));
  assert.ok(extracted.markdown.includes('![后备图](https://pic2.zhimg.com/v2-noscript.png)'));
  assert.ok(extracted.markdown.includes('````markdown\n```c\nint rx_head = 0;\n```\n````'));
  assert.ok(extracted.markdown.includes('| 参数 | 说明 |\n| --- | --- |\n| Mode | Circular \\| Normal / 默认循环 |'));
  assert.ok(!extracted.markdown.includes('赞同 999'));
  assert.ok(!extracted.markdown.includes('复制代码'));
});

test('Web reader honestly flags Zhihu security verification (PLATFORM_BLOCKED) and login wall (NEED_LOGIN)', async () => {
  const challenge = await sites.fetchUrl('https://www.zhihu.com/question/123', {
    includeUserDir: false,
    fetchImpl: async () => makeResponse('<title>安全验证 - 知乎</title><div>请完成验证</div>'),
  });
  assert.equal(challenge.ok, false);
  assert.equal(challenge.error.code, 'PLATFORM_BLOCKED');

  const loginWall = await sites.fetchUrl('https://www.zhihu.com/question/456', {
    includeUserDir: false,
    fetchImpl: async () => makeResponse('<title>登录 - 知乎</title><div>请登录后查看</div>'),
  });
  assert.equal(loginWall.ok, false);
  assert.equal(loginWall.error.code, 'NEED_LOGIN');

  // Regular technical article discussing captcha on a normal blog must NOT false-positive.
  const blog = await sites.fetchUrl('https://blog.example/security-notes', {
    includeUserDir: false,
    fetchImpl: async () => makeResponse('<html><head><title>Web Security Notes</title></head><body><article><h1>Web Security Notes</h1><p>This article explains how websites implement rate limits and why our client refuses to bypass verification gates honestly.</p></article></body></html>'),
  });
  assert.equal(blog.ok, true);
  assert.equal(blog.items[0].title, 'Web Security Notes');
});

test('Intel aggregator combines arXiv + Hacker News (+ optional GitHub), emits JSON + brief_markdown, and degrades partially', async () => {
  const arxivXml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
    <opensearch:totalResults>42</opensearch:totalResults>
    <entry>
      <id>http://arxiv.org/abs/2612.01234v2</id>
      <title>Deterministic Browser Agents</title>
      <summary>A study of safe CDP automation.</summary>
      <published>2026-12-24T12:00:00Z</published>
      <updated>2026-12-25T01:00:00Z</updated>
      <author><name>Alice</name></author>
      <author><name>Bob</name></author>
      <arxiv:primary_category term="cs.AI" />
      <category term="cs.AI" />
      <category term="cs.SE" />
      <arxiv:comment>12 pages, 4 figures</arxiv:comment>
    </entry>
  </feed>`;

  const mockFetch = async (url) => {
    if (url.startsWith('https://export.arxiv.org/api/query')) {
      return makeResponse(arxivXml, { headers: { 'content-type': 'application/atom+xml' } });
    }
    if (url.startsWith('https://hn.algolia.com/api/v1/search')) {
      return makeResponse({
        hits: [{ objectID: '888', title: 'Show HN: agent-pilot', url: 'https://github.com/linxi27667/agent-pilot', author: 'linxi', points: 145, num_comments: 31, created_at: '2026-12-24T18:00:00Z' }],
      });
    }
    if (url.startsWith('https://api.github.com/search/repositories')) {
      return makeResponse({
        items: [{ full_name: 'linxi27667/agent-pilot', html_url: 'https://github.com/linxi27667/agent-pilot', owner: { login: 'linxi27667' }, stargazers_count: 120, language: 'JavaScript', license: { spdx_id: 'MIT' }, description: 'Browser + Desktop bridge' }],
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const digest = await sites.runAdapterCommand('intel', 'digest', {
    query: 'browser agent',
    categories: 'cs.AI,cs.SE',
    days: 7,
    minPoints: 50,
    limit: 5,
    includeGithub: true,
  }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(digest.ok, true);
  assert.equal(digest.meta.partial, false);
  assert.equal(digest.meta.digest.counts.arxiv, 1);
  assert.equal(digest.meta.digest.counts.hackernews, 1);
  // Deduplicated: GitHub URL matches HN story URL -> 2 unique items total in flat items[].
  assert.equal(digest.meta.digest.counts.total_deduped, 2);
  assert.equal(digest.meta.digest.arxiv[0].raw.arxiv_id, '2612.01234');
  assert.equal(digest.meta.digest.arxiv[0].raw.pdf_url, 'https://arxiv.org/pdf/2612.01234v2');
  assert.ok(digest.meta.brief_markdown.includes('# Tech Intel Brief: browser agent'));
  assert.ok(digest.meta.brief_markdown.includes('## arXiv Papers'));
  assert.ok(digest.meta.brief_markdown.includes('## Hacker News'));
  assert.ok(digest.meta.brief_markdown.includes('[PDF](https://arxiv.org/pdf/2612.01234v2)'));

  // Partial degradation when HN returns 429 rate limit
  const partial = await sites.runAdapterCommand('intel', 'digest', {
    query: 'browser agent',
    limit: 5,
  }, {
    includeUserDir: false,
    fetchImpl: async (url) => {
      if (url.startsWith('https://hn.algolia.com')) return makeResponse('rate limited', { status: 429, headers: { 'retry-after': '10' } });
      return makeResponse(arxivXml, { headers: { 'content-type': 'application/atom+xml' } });
    },
  });
  assert.equal(partial.ok, true);
  assert.equal(partial.meta.partial, true);
  assert.equal(partial.meta.digest.counts.arxiv, 1);
  assert.equal(partial.meta.digest.counts.errors, 1);
  assert.equal(partial.meta.digest.errors[0].code, 'RATE_LIMITED');
  assert.ok(partial.meta.brief_markdown.includes('## Source Warnings'));

  // Enriched docs/arxiv helper compatibility
  const docsArxiv = await sites.runAdapterCommand('docs', 'arxiv', { query: 'browser agent', limit: 3 }, { fetchImpl: mockFetch, includeUserDir: false });
  assert.equal(docsArxiv.ok, true);
  assert.equal(docsArxiv.items[0].raw.arxiv_id, '2612.01234');
  assert.equal(docsArxiv.items[0].raw.primary_category, 'cs.AI');
});

test('browserBridge.fetchJsonInPage enforces same-origin GET, SSRF, and classifies 401/412/429', async () => {
  const leaseOptsSeen = [];
  let mockEvalResult = { ok: true, status: 200, url: 'https://portal.example/api/me', contentType: 'application/json', text: '{"user":"alice"}' };
  const fakeCdp = {
    resolveConfig: () => ({ strict: true, profile: 'p', browser: 'chrome', proxy: 'direct', port: 9234, attachExisting: false }),
    identity: { verify: async () => true },
    withLeasedTarget: async (_criteria, opts, fn) => {
      leaseOptsSeen.push(opts);
      return fn({ evalChecked: async () => mockEvalResult });
    },
    withDedicatedTab: async (opts, fn) => {
      leaseOptsSeen.push(opts);
      return fn({ evalChecked: async () => mockEvalResult });
    },
  };

  const okRes = await sites.runAdapterCommand('session-example', 'api-read', {
    url: 'https://portal.example/',
    apiUrl: 'https://portal.example/api/me',
  }, { cdp: fakeCdp, includeUserDir: false });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.backend, 'cdp-browser-json');
  assert.equal(okRes.items[0].raw.data.user, 'alice');
  assert.equal(leaseOptsSeen[0].readOnly, true);
  assert.equal(leaseOptsSeen[0].background, true);
  assert.equal(leaseOptsSeen[0].activate, 'never');

  // Cross-origin API blocked
  const cross = await sites.runAdapterCommand('session-example', 'api-read', {
    url: 'https://portal.example/',
    apiUrl: 'https://other.example/api/me',
  }, { cdp: fakeCdp, includeUserDir: false });
  assert.equal(cross.ok, false);
  assert.equal(cross.error.code, 'SSRF_BLOCKED');

  // 401 -> NEED_LOGIN
  mockEvalResult = { ok: false, status: 401, url: 'https://portal.example/api/me', contentType: 'application/json', text: '{"error":"login"}' };
  const auth = await sites.runAdapterCommand('session-example', 'api-read', {
    url: 'https://portal.example/',
    apiUrl: 'https://portal.example/api/me',
  }, { cdp: fakeCdp, includeUserDir: false });
  assert.equal(auth.ok, false);
  assert.equal(auth.error.code, 'NEED_LOGIN');

  // 412 -> PLATFORM_BLOCKED
  mockEvalResult = { ok: false, status: 412, url: 'https://portal.example/api/me', contentType: 'text/html', text: '<html>blocked</html>' };
  const blocked = await sites.runAdapterCommand('session-example', 'api-read', {
    url: 'https://portal.example/',
    apiUrl: 'https://portal.example/api/me',
  }, { cdp: fakeCdp, includeUserDir: false });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'PLATFORM_BLOCKED');
});

test('scaffold supports chrome-session and api-in-page templates via CLI and MCP exposes Wave 2 tools', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pilot-wave2-'));
  const agentCli = path.resolve(__dirname, '..', 'cli', 'agent.cjs');
  try {
    const cliApi = spawnSync(process.execPath, [
      agentCli, '--write', 'site', 'scaffold', 'my-portal',
      '--strategy', 'cookie', '--template', 'api-in-page',
      '--domain', 'portal.example', '--out-dir', tmpDir,
    ], { encoding: 'utf8' });
    assert.equal(cliApi.status, 0);
    const cliApiJson = JSON.parse(cliApi.stdout);
    assert.equal(cliApiJson.data.template, 'api-in-page');
    const generated = fs.readFileSync(cliApiJson.data.filePath, 'utf8');
    assert.ok(generated.includes('ctx.browser.fetchJsonInPage'));

    const check = sites.checkAdapters('my-portal', { sitesDir: tmpDir });
    assert.equal(check.ok, true);

    const mcp = createMcpDispatcher({ readOnly: true });
    const listRes = await mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = listRes.result.tools.map((t) => t.name);
    assert.equal(names.length, 26);
    for (const toolName of ['site_doctor', 'site_bilibili_read', 'site_github_health', 'site_intel_digest', 'pilot_doctor', 'trace_report', 'snapshot_diff', 'contract_audit']) {
      assert.ok(names.includes(toolName), `Expected ${toolName}`);
    }

    // Read-only MCP blocks site_scaffold even with template preset
    const blocked = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'site_scaffold', arguments: { site: 'ro-test', template: 'chrome-session', outDir: tmpDir } },
    });
    assert.equal(blocked.result.isError, true);
    assert.equal(blocked.result.structuredContent.error.code, 'READ_ONLY_BLOCKED');

    // Validate SSRF guard through MCP site_bilibili_read (no network needed)
    const ssrfMcp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'site_bilibili_read', arguments: { action: 'video', target: 'http://127.0.0.1:8080/video/BV1xx411c7mD' } },
    });
    assert.equal(ssrfMcp.result.isError, true);
    assert.equal(ssrfMcp.result.structuredContent.error.code, 'SSRF_BLOCKED');

    // Validate bad input through MCP site_intel_digest (no network needed)
    const badIntel = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'site_intel_digest', arguments: {} },
    });
    assert.equal(badIntel.result.isError, true);
    assert.equal(badIntel.result.structuredContent.error.code, 'BAD_INPUT');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
