'use strict';

/**
 * Reference skeleton adapter demonstrating how to reuse agent-pilot's logged-in
 * CDP browser session pool (`strategy: 'cookie'`, `access: 'read'`, zero focus steal).
 *
 * Supports two battle-tested reuse patterns:
 * 1. `read`: Extract rendered DOM article Markdown via `ctx.browser.extractPage()`
 * 2. `api-read`: Call a same-origin read-only GET JSON API inside the logged-in
 *    Chrome/Edge tab via `ctx.browser.fetchJsonInPage()` (zero cookie export!)
 *
 * Security rules:
 * - Zero hardcoded cookies, tokens, passwords, or private internal URLs.
 * - Strictly read-only; stops on CAPTCHA/verification gates (PLATFORM_BLOCKED)
 *   and login walls (NEED_LOGIN / AUTH_REQUIRED).
 * - Copy/generate your own site adapter via:
 *     node cli/agent.cjs --write site scaffold <site> --strategy cookie --template api-in-page --domain example.com
 */

const { makeItem } = require('../errors');

module.exports = {
  site: 'session-example',
  title: 'Logged-In Chrome CDP Session Skeleton',
  description: 'Reference read-only template showing how to reuse an existing logged-in Chrome/Edge tab (DOM Markdown extraction & same-origin GET JSON API) via agent-pilot CDP leases.',
  strategy: 'cookie',
  domains: [],
  requiresAuth: true,
  sourceAttribution: 'agent-pilot native skeleton (OpenCLI cookie strategy pattern)',
  commands: [
    {
      name: 'read',
      description: 'Extract main Markdown from an authenticated URL inside the dedicated background browser profile',
      access: 'read',
      strategy: 'cookie',
      args: [
        { name: 'url', type: 'string', required: true, help: 'Authenticated target http(s) URL openable in the dedicated --scene browser' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs --scene chrome site run session-example read --url https://example.com/dashboard',
      async run(args, ctx) {
        const pageData = await ctx.browser.extractPage(args.url, {
          timeoutMs: ctx.timeoutMs,
          preferExistingTab: true,
        });
        return {
          backend: 'cdp-browser',
          items: [
            makeItem({
              title: pageData.title,
              url: pageData.url,
              author: pageData.author,
              publishedAt: pageData.published_at,
              text: pageData.markdown || pageData.text,
              raw: { source: pageData.source, authenticatedContext: true },
            }),
          ],
        };
      },
    },
    {
      name: 'api-read',
      description: 'Call a same-origin read-only GET JSON endpoint inside an already logged-in Chrome/Edge tab (no cookie export)',
      access: 'read',
      strategy: 'cookie',
      args: [
        { name: 'url', type: 'string', required: true, help: 'Origin page URL open in the logged-in --scene browser' },
        { name: 'apiUrl', type: 'string', required: true, help: 'Same-origin https:// GET JSON API URL' },
      ],
      columns: ['title', 'url', 'text'],
      example: 'node cli/agent.cjs --scene chrome site run session-example api-read --url https://example.com/ --apiUrl https://example.com/api/me',
      async run(args, ctx) {
        const res = await ctx.browser.fetchJsonInPage(args.url, args.apiUrl, {
          timeoutMs: ctx.timeoutMs,
          preferExistingTab: true,
        });
        return {
          backend: 'cdp-browser-json',
          items: [
            makeItem({
              title: new URL(res.url).pathname,
              url: res.url,
              text: JSON.stringify(res.data).slice(0, 4000),
              raw: {
                status: res.status,
                contentType: res.contentType,
                authenticatedContext: true,
                data: res.data,
              },
            }),
          ],
        };
      },
    },
  ],
};
