# Third-Party Notices

`agent-pilot` is licensed under the MIT License (see `LICENSE`).

The pluggable site adapter layer (`lib/sites/`), documented in `docs/site-adapters.md`, adapts architectural concepts, schemas, and selected public-API integrations from the following open-source projects (without vendoring their full source trees or adding their runtime dependencies):

## 1. OpenCLI

- **Repository**: <https://github.com/jackwener/OpenCLI> (user fork: <https://github.com/linxi27667/OpenCLI>)
- **License**: Apache License 2.0 (<https://www.apache.org/licenses/LICENSE-2.0>)
- **Inspected commit**: `58cef04`
- **What was adapted (modified for Node.js CommonJS zero-dependency runtime)**:
  - Declarative adapter schema and `strategy` enum (`public`, `cookie`, `intercept`, `ui`, `local`) in `lib/sites/registry.js` and `lib/sites/scaffold.js`.
  - Article extraction heuristics and in-page extraction strategy inspired by `src/browser/article-extract.ts` and `clis/web/read.js`, re-implemented without external DOM/Turndown dependencies in `lib/sites/html.js`.
  - Public endpoint definitions for Hacker News (`clis/hackernews/top.js`), MDN (`clis/mdn/search.js`), and arXiv (`clis/arxiv/search.js`), adapted in `lib/sites/adapters/hackernews.js` and `lib/sites/adapters/docs.js`.

## 2. Agent-Reach

- **Repository**: <https://github.com/Panniantong/Agent-Reach> (user fork: <https://github.com/linxi27667/Agent-Reach>)
- **License**: MIT License — Copyright (c) 2025 Agent Eyes
- **Inspected commit**: `af15a76`
- **What was adapted (re-implemented in Node.js CommonJS)**:
  - Unified result envelope (`schema_version`, `ok`, `items`, `meta`, `error`) and error taxonomy (`PLATFORM_BLOCKED`, `RATE_LIMITED`, `NEED_LOGIN`, `NOT_FOUND`, `BAD_INPUT`, `TIMEOUT`, `UPSTREAM_BROKEN`) inspired by `agent_reach/runtime/result.py` in `lib/sites/errors.js`.
  - Public HTTP(S) SSRF validation rules and anti-bot/challenge page detection adapted from `agent_reach/utils/url.py` and `agent_reach/channels/web.py` in `lib/sites/urlSafety.js`.
  - GitHub REST API and V2EX JSON API read-only patterns adapted from `agent_reach/channels/github.py` and `agent_reach/channels/v2ex.py` in `lib/sites/adapters/github.js` and `lib/sites/adapters/v2ex.js`.

## MIT License Notice (Agent-Reach)

> Copyright (c) 2025 Agent Eyes
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Apache-2.0 Notice Summary (OpenCLI)

Modified CommonJS adaptations derived from OpenCLI designs carry prominent source attribution headers inside the corresponding files under `lib/sites/`. No endorsement by upstream authors is implied.
