# Pluggable Site Adapters & Web Intelligence (`lib/sites`)

`agent-pilot` includes a zero-extra-dependency site adapter and web intelligence layer (`lib/sites/`), absorbing core patterns from:

- **OpenCLI** (`Apache-2.0`, `https://github.com/jackwener/OpenCLI`): declarative site command schema (`site`, `name`, `access`, `strategy`, `domains`, `args`, `columns`), strategy taxonomy (`public` / `cookie` / `intercept` / `ui` / `local`), in-page article & API reuse heuristics, Bilibili/arXiv/HN endpoint contracts, and `scaffold` / `check` developer workflow.
- **Agent-Reach** (`MIT`, `https://github.com/Panniantong/Agent-Reach`): unified JSON envelope (`{schema_version, ok, site, command, strategy, backend, items, meta, error}`), strict public-URL SSRF guards (including per-hop redirect checks and IPv4/IPv6 private ranges), URL credential scrubbing, honest anti-bot/CAPTCHA stopping (`PLATFORM_BLOCKED`), and zero-key public channels.

No new runtime npm dependencies were added (built on Node.js >= 22 built-ins and global `fetch`).

> **Error code note**: `NEED_LOGIN` is `agent-pilot`'s canonical code equivalent to OpenCLI's `AUTH_REQUIRED` (manual login required; never hardcode cookies or bypass login gates). Anti-bot/risk-control/CAPTCHA gates always return `PLATFORM_BLOCKED` with `disposition.retry = 'unsafe'`.

## CLI Commands

```bash
# Discover built-in + user adapters
node cli/agent.cjs site list [--site github|bilibili|intel] [--sites-dir DIR] [--compact]
node cli/agent.cjs site info bilibili

# Static validation & contract conformance audit (no network traffic)
node cli/agent.cjs site check [site] [--sites-dir DIR]
node cli/agent.cjs site doctor [site] [--sites-dir DIR] [--strict]

# Generic Public Registries & Multi-Feed Batch Aggregator (crates.io / PyPI / JSON registries / RSS+Atom+JSON Feed)
node cli/agent.cjs site run registry crates --query "serde" --limit 5
node cli/agent.cjs site run registry pypi --package httpx
node cli/agent.cjs site run registry query --url https://crates.io/api/v1/crates?q=tauri --itemsPath crates --limit 5
node cli/agent.cjs site run registry feeds --urls https://hnrss.org/frontpage,https://blog.rust-lang.org/feed.xml --limit 15
node cli/agent.cjs site run feed batch --urls https://hnrss.org/frontpage,https://blog.rust-lang.org/feed.xml --limit 15

# Bilibili (public APIs first; stops honestly on HTTP 412 / -352 / login gates)
node cli/agent.cjs site run bilibili video --target BV1xx411c7mD [--page 2]
node cli/agent.cjs site run bilibili user --target 946974
node cli/agent.cjs site run bilibili comments --target BV1xx411c7mD [--top | --parent <rpid>] [--limit 20]
node cli/agent.cjs site run bilibili subtitle --target BV1xx411c7mD [--lang zh-CN] [--includeCues]
node cli/agent.cjs site run bilibili hot --limit 10

# GitHub (health checkup + deep search; optional GITHUB_TOKEN / GH_TOKEN env var only)
node cli/agent.cjs site run github repo --target linxi27667/agent-pilot
node cli/agent.cjs site run github health --target linxi27667/agent-pilot [--commitsLimit 5] [--includeReadme]
node cli/agent.cjs site run github search --query "browser agent" --sort stars --language javascript --minStars 50 --excludeArchived
node cli/agent.cjs site run github issues --target linxi27667/agent-pilot --limit 5
node cli/agent.cjs site run github releases --target linxi27667/agent-pilot --limit 5

# Tech intel batch aggregator (arXiv + Hacker News + optional GitHub -> JSON + brief_markdown)
node cli/agent.cjs site run intel digest --query "browser agent" --categories cs.AI,cs.SE --days 7 --minPoints 50 --limit 5
node cli/agent.cjs site run intel arxiv-recent --categories cs.AI,cs.LG --days 3 --limit 10
node cli/agent.cjs site run intel hn-brief --feed top --minPoints 100 --limit 10

# Docs, Feeds, Hacker News, V2EX, and Web/Chinese tech-blog Markdown extraction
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
node cli/agent.cjs site fetch https://www.bilibili.com/video/BV1xx411c7mD
node cli/agent.cjs site fetch https://space.bilibili.com/946974
node cli/agent.cjs site fetch https://www.v2ex.com/t/1000
node cli/agent.cjs --scene chrome site fetch https://example.com --mode browser

# Scaffold a new user adapter (requires --write)
node cli/agent.cjs --write site scaffold my-site --domain example.com --strategy public --with-test
node cli/agent.cjs --write site scaffold my-catalog --domain catalog.example.org --template public-registry --with-test
node cli/agent.cjs --write site scaffold my-blog --domain blog.example --strategy cookie --template chrome-session --with-test
node cli/agent.cjs --write site scaffold my-portal --domain portal.example --strategy cookie --template api-in-page --with-test
```

User adapters are loaded from `AGENT_PILOT_SITES_DIR` or `%LOCALAPPDATA%\AgentBrowserBridge\sites` (Linux/macOS: `~/.local/share/AgentBrowserBridge/sites`).

## MCP Tools

The MCP server (`node cli/mcp.cjs`) exposes **8 site tools** alongside the 14 `desktop_*` tools (**22 tools total**):

| Tool | Read-Only | Description |
| --- | --- | --- |
| `site_list` | Yes | List built-in and user adapters (`site`, `sitesDir`, `includeCommands`). |
| `site_doctor` | Yes | Run offline conformance & security contract audit across built-in and user adapters (`site`, `sitesDir`, `strict`). |
| `site_run` | Yes* | Execute any adapter command (`site`, `command`, `args`, `sitesDir`, `timeoutMs`). *Commands with `access: 'write'` require `--write`. |
| `site_fetch` | Yes | Auto-route any public `http(s)` URL (`url`, `mode: auto\|direct\|browser`). |
| `site_bilibili_read` | Yes | Dedicated shortcut for `bilibili` (`action: video\|user\|comments\|subtitle\|hot`, `target`, `page`, `parent`, `top`, `lang`, `includeCues`, `limit`). |
| `site_github_health` | Yes | Dedicated shortcut for `github/health` (stars, license, commits, releases, issues/PRs, grade & Markdown report). |
| `site_intel_digest` | Yes | Dedicated shortcut for `intel/digest` (arXiv + HN + optional GitHub -> structured `meta.digest` JSON + `meta.brief_markdown`). |
| `site_scaffold` | No (`--write`) | Generate a new adapter file (`site`, `command`, `strategy`, `template: default\|public-registry\|chrome-session\|api-in-page`, `domain`, `outDir`, `withTest`, `force`). |

## Built-in Adapters

| Site | Commands | Strategy | Notes |
| --- | --- | --- | --- |
| `registry` | `query`, `crates`, `pypi`, `feeds` | `public` | Generic paginated public JSON registry reader (dot-path extraction, bounded `maxPages`, SSRF origin check, TTL cache), crates.io & PyPI lookups, plus deduplicated multi-feed RSS/Atom/JSON Feed batching. |
| `web` | `read`, `extract`, `search` | `public` / `local` / `cookie` fallback | Enhanced Chinese tech-blog/Zhihu/WeChat/Juejin/CSDN/CNBlogs Markdown extractor (code fences w/ `data-lang` & dynamic backticks, GFM tables w/ escaped pipes, lazy images + `<noscript>` recovery + `<figcaption>`, redirect unwrapping, `<ol>`/`<ul>` nesting), Zhihu/WeChat/Bilibili verification & login wall detection, SPA fallback to leased background CDP tab. |
| `bilibili` | `video`, `user`, `comments`, `subtitle`, `hot` | `public` | Public APIs first (`view`, `card`, `relation/stat`, `reply`, `player/v2`, `popular`, `b23.tv` SSRF-safe redirect). Stops honestly on HTTP 412 / `-352` / `-412` (`PLATFORM_BLOCKED`) and `-101` / `need_login_subtitle` (`NEED_LOGIN`). Scrubs raw signed `subtitle_url` tokens. |
| `github` | `repo`, `health`, `issues`, `releases`, `search` | `public` | Public GitHub REST API with optional `GH_TOKEN`/`GITHUB_TOKEN` env var (never hardcoded or echoed). `health` produces deterministic grade/scorecard + Markdown report + rate-limit headers. Deep `search` adds `sort`, `order`, `language`, `minStars`, `topic`, `license`, `pushedAfter`, `excludeArchived`. |
| `intel` | `digest`, `arxiv-recent`, `hn-brief` | `public` | Batch tech intelligence aggregator combining `arXiv` Atom API + `Hacker News` Firebase/Algolia (+ optional GitHub), deduplicating entries and emitting structured JSON (`meta.digest`) + `meta.brief_markdown` with transparent partial-failure warnings. |
| `feed` | `read` | `public` | Zero-dep RSS 2.0, Atom 1.0, and JSON Feed 1.1 parser (supports `--xml` offline). |
| `hackernews` | `top`, `new`, `best`, `item`, `search` | `public` | Firebase JSON API + Algolia HN Search API. |
| `v2ex` | `hot`, `node`, `topic`, `user` | `public` | Public V2EX JSON API. |
| `docs` | `mdn`, `npm`, `arxiv` | `public` | MDN Search API, npm Registry metadata, and enriched arXiv Atom API (`lib/sites/arxiv.js` shared helper). |
| `session-example` | `read`, `api-read` | `cookie` | Reference skeleton reusing `agent-pilot`'s leased background CDP tabs for both DOM Markdown extraction (`extractPage`) and same-origin read-only GET JSON APIs (`fetchJsonInPage`). |

## Reusing Logged-In Chrome (`chrome-session` & `api-in-page` Templates)

When migrating an authenticated OpenCLI site rule on demand:

1. Generate a reusable template:
   ```bash
   # DOM Markdown extraction (with URL auto-routing canHandle/handleUrl)
   node cli/agent.cjs --write site scaffold <site> --strategy cookie --template chrome-session --domain <host> --with-test

   # Same-origin GET JSON API inside the already logged-in Chrome/Edge tab (zero cookie export!)
   node cli/agent.cjs --write site scaffold <site> --strategy cookie --template api-in-page --domain <host> --with-test
   ```
2. Map OpenCLI helpers to `agent-pilot`:
   - `fetch(...)` (public) -> `ctx.http.fetchPublic()` / `ctx.http.fetchJson()`.
   - `apiGet(page, path, opts)` (logged-in same-origin GET) -> `ctx.browser.fetchJsonInPage(originUrl, apiUrl)`.
   - `page.evaluate(...)` (read-only DOM) -> `ctx.browser.extractPage()` or `ctx.browser.evaluateReadOnly()`.
3. Security invariants enforced automatically by `browserBridge.js`:
   - `readOnly: true`, `background: true`, `activate: 'never'`, `keepOpen: true`, `closeOnExit: false`, and cross-process target leases.
   - `fetchJsonInPage` enforces `GET`-only, same-origin check against the leased page, public-URL SSRF checks, and honest error mapping (`401/403` -> `NEED_LOGIN`, `412`/challenge -> `PLATFORM_BLOCKED`, `429` -> `RATE_LIMITED`).
4. Preserve upstream Apache-2.0 attribution in `sourceAttribution`.
5. Validate offline: `node cli/agent.cjs site check <site>`.
6. Run against your existing dedicated browser window:
   `node cli/agent.cjs --scene chrome site run <site> read --url https://<host>/...`

## Security & Compliance Policy

- **No hardcoded credentials**: tokens are read only from environment variables (`GH_TOKEN`/`GITHUB_TOKEN`) or used in place inside existing local browser logins (never exported).
- **No anti-bot bypass**: Cloudflare challenges, CAPTCHA gates, Zhihu/Bilibili/WeChat verification walls, and HTTP 412 risk-control responses are detected honestly and returned as `PLATFORM_BLOCKED` (`disposition.retry = 'unsafe'`). Login walls return `NEED_LOGIN` (OpenCLI `AUTH_REQUIRED` equivalent).
- **SSRF protection**: all direct HTTP fetches, redirects (including `b23.tv`), subtitle URLs, and `fetchJsonInPage` targets block loopback, RFC1918, CGNAT, link-local/metadata, IPv6 ULA/link-local, single-label hosts, non-HTTP(S) schemes, and embedded `user:pass@` URLs.

## Upstream Fork Absorption & Retention Assessment

Based on shallow clones of `linxi27667/OpenCLI` (`58cef04`, 178 site directories) and `linxi27667/Agent-Reach` (`af15a76`, 14 Python channels):

| Upstream Fork | Absorbed into `agent-pilot` (Wave 1 + Wave 2) | Remaining / Final Retention Recommendation |
| --- | --- | --- |
| **OpenCLI** (`Apache-2.0`) | Declarative adapter schema & strategy taxonomy; `scaffold` (`default`/`chrome-session`/`api-in-page`) & `check` lifecycle; Chinese blog/Zhihu/WeChat HTML-to-Markdown extractor + in-page expression; `hackernews`, `docs` (`mdn`, `npm`, `arxiv`), `intel` (`arxiv-recent`, `hn-brief`), `bilibili` (`video`, `user`, `comments`, `subtitle`, `hot`), `session-example` (`read`, `api-read`). | ~170 long-tail site rules (Xiaohongshu, Twitter/X, Reddit, LinkedIn, Amazon, BOSS, etc.), Chrome Extension bridge, Electron App, and WBI/cookie write commands. **Recommendation: keep local reference / GitHub fork archived or low-priority reference** — no need to vendor; migrate individual high-value sites on demand via `site scaffold --template api-in-page`. |
| **Agent-Reach** (`MIT`) | Unified JSON envelope & error taxonomy (`PLATFORM_BLOCKED`, `NEED_LOGIN`, `RATE_LIMITED`, etc.); SSRF public-URL validator & credential scrubber; anti-bot/verification honest stop; `web`, `github` (`repo`, `health`, deep `search`), `v2ex`, `bilibili` public-first API patterns. | Python/uv runtime & optional binaries (`yt-dlp` YouTube audio/subtitle download, Xiaoyuzhou Groq Whisper transcription, hosted Exa MCP fallback, Python-based social session sync). **Recommendation: keep GitHub fork only if you need media transcription (`yt-dlp` + Whisper) or Python social channels; otherwise safe to archive/drop after Wave 2.** |
