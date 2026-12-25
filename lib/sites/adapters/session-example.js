'use strict';

/**
 * Reference skeleton adapter demonstrating how to reuse agent-pilot's logged-in
 * CDP browser session pool (`strategy: 'cookie'`, `access: 'read'`, zero focus steal).
 *
 * Security rules:
 * - Zero hardcoded cookies, tokens, passwords, or private internal URLs.
 * - Strictly read-only; stops on CAPTCHA/verification gates (PLATFORM_BLOCKED).
 * - Copy/generate your own site adapter via:
 *     node cli/agent.cjs --write site scaffold <site> --strategy cookie --domain example.com
 */

const { makeItem } = require('../errors');

module.exports = {
  site: 'session-example',
  title: 'Logged-In Session Skeleton (Example)',
  description: 'Reference read-only template showing how to reuse an existing logged-in Chrome/Edge tab via agent-pilot CDP leases.',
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
  ],
};
