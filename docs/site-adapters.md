# Pluggable Site Adapters & Web Intelligence (`lib/sites`)

`agent-pilot` now includes a zero-extra-dependency site adapter and web intelligence layer (`lib/sites/`), absorbing core patterns from:

- **OpenCLI** (`Apache-2.0`, `https://github.com/jackwener/OpenCLI`): declarative site command schema (`site`, `name`, `access`, `strategy`, `domains`, `args`, `columns`), strategy taxonomy (`public` / `cookie` / `intercept` / `ui` / `local`), in-page article extraction heuristics, and `scaffold` / `check` developer workflow.
- **Agent-Reach** (`MIT`, `https://github.com/Panniantong/Agent-Reach`): unified JSON envelope (`{schema_version, ok, site, command, strategy, backend, items, meta, error}`), strict public-URL SSRF guards (including per-hop redirect checks and IPv4/IPv6 private ranges), URL credential scrubbing, honest anti-bot/CAPTCHA stopping (`PLATFORM_BLOCKED`), and zero-key public channels.

No new runtime npm dependencies were added (built on Node.js >= 22 built-ins and global `fetch`).

## CLI Commands

```bash
# Discover built-in + user adapters
node cli/agent.cjs site list [--site github] [--sites-dir DIR] [--compact]
node cli/agent.cjs site info github

# Static validation (no network traffic)
node cli/agent.cjs site check [site] [--sites-dir DIR]

# Run a site adapter command
node cli/agent.cjs site run github repo --target linxi27667/agent-pilot
node cli/agent.cjs site run github issues --target linxi27667/agent-pilot --limit 5
node cli/agent.cjs site run github releases --target linxi27667/agent-pilot --limit 5
node cli/agent.cjs site run hackernews top --limit 10
node cli/agent.cjs site run hackernews search --query "CDP" --limit 5
node cli/agent.cjs site run v2ex hot --limit 10
node cli/agent.cjs site run feed read --url https://hnrss.org/frontpage --limit 10
node cli/agent.cjs site run docs mdn --query "AbortController" --locale zh-CN
node cli/agent.cjs site run docs npm --package ws
node cli/agent.cjs site run docs arxiv --query "browser agent" --limit 5
node cli/agent.cjs site run web read --url https://example.com [--mode auto|direct|browser]
node cli/agent.cjs site run web extract --file ./page.html
node cli/agent.cjs site run web search --query "agent-pilot" --limit 5

# Auto-route any public URL to the matching adapter
node cli/agent.cjs site fetch https://github.com/linxi27667/agent-pilot
node cli/agent.cjs site fetch https://www.v2ex.com/t/1000
node cli/agent.cjs --scene chrome site fetch https://example.com --mode browser

# Scaffold a new user adapter (requires --write)
node cli/agent.cjs --write site scaffold my-site --domain example.com --strategy public --with-test
node cli/agent.cjs --write site scaffold my-portal --domain portal.example --strategy cookie
```

User adapters are loaded from `AGENT_PILOT_SITES_DIR` or `%LOCALAPPDATA%\AgentBrowserBridge\sites` (Linux/macOS: `~/.local/share/AgentBrowserBridge/sites`).

## MCP Tools

The existing MCP server (`node cli/mcp.cjs`) now exposes 4 site tools alongside the 14 `desktop_*` tools:

| Tool | Read-Only | Description |
| --- | --- | --- |
| `site_list` | Yes | List built-in and user adapters (`site`, `sitesDir`, `includeCommands`). |
| `site_run` | Yes* | Execute an adapter command (`site`, `command`, `args`, `sitesDir`, `timeoutMs`). *Commands with `access: 'write'` require `--write`. |
| `site_fetch` | Yes | Auto-route any public `http(s)` URL (`url`, `mode: auto\|direct\|browser`). |
| `site_scaffold` | No (`--write`) | Generate a new adapter file (`site`, `command`, `strategy`, `domain`, `outDir`, `withTest`, `force`). |

## Built-in Adapters

| Site | Commands | Strategy | Notes |
| --- | --- | --- | --- |
| `web` | `read`, `extract`, `search` | `public` / `local` / `cookie` fallback | Zero-dep HTML-to-Markdown extractor, offline `--file`/`--html` extraction, DuckDuckGo HTML search, SPA fallback to leased background CDP tab when `--scene` is configured. |
| `github` | `repo`, `issues`, `releases`, `search` | `public` | Public GitHub REST API; optional `GH_TOKEN` / `GITHUB_TOKEN` env var (never hardcoded). |
| `feed` | `read` | `public` | Zero-dep RSS 2.0, Atom 1.0, and JSON Feed 1.1 parser (supports `--xml` offline). |
| `hackernews` | `top`, `new`, `best`, `item`, `search` | `public` | Firebase JSON API + Algolia HN Search API. |
| `v2ex` | `hot`, `node`, `topic`, `user` | `public` | Public V2EX JSON API. |
| `docs` | `mdn`, `npm`, `arxiv` | `public` | MDN Search API, npm Registry metadata, arXiv Atom API. |
| `session-example` | `read` | `cookie` | Reference skeleton reusing `agent-pilot`'s leased background CDP tabs (`readOnly: true`, `background: true`, `activate: 'never'`, `keepOpen: true`). |

## Security & Compliance Policy

- **No hardcoded credentials**: tokens are read only from environment variables (`GH_TOKEN`/`GITHUB_TOKEN`) or existing local browser logins.
- **No anti-bot bypass**: Cloudflare challenges, CAPTCHA gates, and network block pages are detected honestly and returned as `PLATFORM_BLOCKED` with `disposition.retry = 'unsafe'`.
- **SSRF protection**: all direct HTTP fetches and every redirect hop block loopback, private RFC1918, CGNAT, link-local/metadata, IPv6 ULA/link-local, single-label hosts, non-HTTP(S) schemes, and embedded `user:pass@` URLs.
- **Zero-focus-steal browser reuse**: `browserBridge.js` wraps `lib/cdp` with `readOnly: true`, `background: true`, `activate: 'never'`, `keepOpen: true`, `closeOnExit: false`, and cross-process target leases.

## Migrating OpenCLI Rules

1. Run `node cli/agent.cjs --write site scaffold <site> --strategy <public|cookie|ui> --domain <host>`.
2. Map OpenCLI `cli({ site, name, access, strategy, domain, args, columns, func })` to `module.exports = { site, domains, strategy, sourceAttribution, commands: [{ name, access, strategy, args, columns, run(args, ctx) }] }`.
3. Replace `fetch()` calls with `ctx.http.fetchPublic()` / `ctx.http.fetchJson()`.
4. For `cookie` / `ui` adapters, replace `page.evaluate(...)` with `ctx.browser.extractPage()` or `ctx.browser.evaluateReadOnly()` (keeps CDP leases background and read-only).
5. Preserve upstream Apache-2.0 attribution in `sourceAttribution`.
6. Verify with `node cli/agent.cjs site check <site>`.

## Upstream Fork Absorption & Retention Assessment

Based on shallow clones of `linxi27667/OpenCLI` (`58cef04`, 178 site directories) and `linxi27667/Agent-Reach` (`af15a76`, 14 Python channels):

| Upstream Fork | Already Absorbed into `agent-pilot` | Not Absorbed (Keep Fork for Reference / Future Sync) |
| --- | --- | --- |
| **OpenCLI** (`Apache-2.0`) | Declarative adapter schema & strategy taxonomy; `scaffold` / `check` lifecycle; HTML article extraction heuristics & in-page expression; `hackernews`, `docs` (`mdn`, `npm`, `arxiv`), `web/read` core design. | 170+ platform-specific logged-in/intercept/UI site scripts (Xiaohongshu, Bilibili, Zhihu, Twitter/X, Reddit, LinkedIn, Amazon, etc.), OpenCLI Browser Bridge Chrome extension & Electron App, `@mozilla/readability` + `turndown` rich pipeline. **Recommendation: keep fork as reference catalog** so individual site rules can be migrated on demand via `site scaffold`. |
| **Agent-Reach** (`MIT`) | Unified JSON envelope & error taxonomy; SSRF public-URL validator & credential scrubber; anti-bot challenge honest stop (`PLATFORM_BLOCKED`); `web`, `github`, `v2ex` public read-only logic. | Python/uv runtime & optional binaries (`yt-dlp` YouTube/Bilibili audio & subtitle transcription, Xiaoyuzhou Groq Whisper, Exa hosted MCP fallback, Cloak/Boss/Xueqiu/Social platform session sync). **Recommendation: keep fork** if you need media transcription (`yt-dlp` + Whisper) or Python-specific social channels. |
