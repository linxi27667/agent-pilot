'use strict';

/**
 * GitHub public read-only site adapter.
 *
 * Adapted from Agent-Reach (`agent_reach/channels/github.py`, MIT License,
 * Copyright (c) 2025 Agent Eyes) and OpenCLI (Apache-2.0).
 *
 * Supports optional GITHUB_TOKEN / GH_TOKEN environment variable for higher
 * rate limits; never hardcodes or logs credentials.
 */

const { ERROR_CODES, makeItem, siteFail } = require('../errors');
const { hostMatches } = require('../urlSafety');

const GITHUB_API = 'https://api.github.com';
const MAX_README_CHARS = 50000;
const REPO_TARGET_RE = /^(?:https?:\/\/(?:www\.)?github\.com(?::\d+)?\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(issues|pull|releases)(?:\/(\d+|tag\/[^/?#]+))?)?\/?(?:[?#].*)?$/i;

function parseGitHubTarget(rawTarget) {
  const input = String(rawTarget || '').trim();
  const m = input.match(REPO_TARGET_RE);
  if (!m) {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'Target must be owner/repo or a github.com repo/issues/pull/releases URL');
  }
  const owner = m[1];
  const repo = m[2];
  if (owner.replace(/\./g, '') === '' || repo.replace(/\./g, '') === '') {
    throw siteFail(ERROR_CODES.BAD_INPUT, 'Repository owner and name cannot consist only of dots');
  }
  const section = m[3] ? m[3].toLowerCase() : null;
  const sub = m[4] || null;
  const number = sub && /^\d+$/.test(sub) ? Number(sub) : null;
  return { owner, repo, section, sub, number };
}

function authHeaders(env, accept = 'application/vnd.github+json') {
  const headers = { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' };
  const token = env?.GH_TOKEN || env?.GITHUB_TOKEN;
  if (token && String(token).trim()) {
    headers.Authorization = `Bearer ${String(token).trim()}`;
  }
  return headers;
}

function mapRepoItem(repo, readmeText = null) {
  return makeItem({
    title: repo.full_name || repo.name,
    url: repo.html_url,
    author: repo.owner?.login || null,
    publishedAt: repo.created_at || null,
    text: readmeText !== null ? readmeText : (repo.description || null),
    raw: {
      description: repo.description || null,
      stars: repo.stargazers_count ?? null,
      forks: repo.forks_count ?? null,
      language: repo.language || null,
      topics: Array.isArray(repo.topics) ? repo.topics : [],
      pushed_at: repo.pushed_at || null,
      open_issues: repo.open_issues_count ?? null,
      archived: Boolean(repo.archived),
      license: repo.license?.spdx_id || null,
      default_branch: repo.default_branch || null,
    },
  });
}

async function fetchRepoSummary(owner, repo, ctx, includeReadme = true) {
  const headers = authHeaders(ctx.env);
  const infoRes = await ctx.http.fetchJson(`${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, { headers });
  let readme = null;
  if (includeReadme) {
    try {
      const readmeRes = await ctx.http.fetchPublic(
        `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/readme`,
        { headers: authHeaders(ctx.env, 'application/vnd.github.raw') },
      );
      readme = readmeRes.text.slice(0, MAX_README_CHARS);
    } catch (err) {
      if (err?.code !== ERROR_CODES.NOT_FOUND) throw err;
    }
  }
  return {
    backend: 'github-api',
    items: [mapRepoItem(infoRes.data, readme)],
  };
}

async function fetchIssueDetail(owner, repo, number, ctx) {
  const headers = authHeaders(ctx.env);
  const base = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const issueRes = await ctx.http.fetchJson(`${base}/issues/${number}`, { headers });
  const issue = issueRes.data;
  const commentsRes = await ctx.http.fetchJson(`${base}/issues/${number}/comments?per_page=50`, { headers });
  const comments = Array.isArray(commentsRes.data) ? commentsRes.data : [];
  const parts = [issue.body || ''];
  for (const c of comments) {
    parts.push(`\n@${c.user?.login || 'unknown'}: ${c.body || ''}`);
  }
  return {
    backend: 'github-api',
    items: [
      makeItem({
        title: issue.title,
        url: issue.html_url,
        author: issue.user?.login || null,
        publishedAt: issue.created_at || null,
        text: parts.join('\n').trim(),
        raw: {
          number: issue.number,
          state: issue.state,
          labels: Array.isArray(issue.labels) ? issue.labels.map((lb) => lb.name).filter(Boolean) : [],
          comments_count: issue.comments ?? comments.length,
          is_pull_request: Boolean(issue.pull_request),
        },
      }),
    ],
  };
}

async function fetchIssuesList(owner, repo, { state = 'open', limit = 10 }, ctx) {
  const capped = Math.max(1, Math.min(50, Number(limit) || 10));
  const safeState = ['open', 'closed', 'all'].includes(state) ? state : 'open';
  const url = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=${encodeURIComponent(safeState)}&per_page=${capped}`;
  const res = await ctx.http.fetchJson(url, { headers: authHeaders(ctx.env) });
  const rows = Array.isArray(res.data) ? res.data : [];
  return {
    backend: 'github-api',
    items: rows.slice(0, capped).map((issue) => makeItem({
      title: issue.title,
      url: issue.html_url,
      author: issue.user?.login || null,
      publishedAt: issue.created_at || null,
      text: (issue.body || '').slice(0, 600) || null,
      raw: {
        number: issue.number,
        state: issue.state,
        comments_count: issue.comments ?? 0,
        is_pull_request: Boolean(issue.pull_request),
        labels: Array.isArray(issue.labels) ? issue.labels.map((lb) => lb.name).filter(Boolean) : [],
      },
    })),
  };
}

async function fetchReleases(owner, repo, limit, ctx) {
  const capped = Math.max(1, Math.min(30, Number(limit) || 10));
  const url = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=${capped}`;
  const res = await ctx.http.fetchJson(url, { headers: authHeaders(ctx.env) });
  const rows = Array.isArray(res.data) ? res.data : [];
  return {
    backend: 'github-api',
    items: rows.slice(0, capped).map((rel) => makeItem({
      title: rel.name || rel.tag_name,
      url: rel.html_url,
      author: rel.author?.login || null,
      publishedAt: rel.published_at || rel.created_at || null,
      text: (rel.body || '').slice(0, 4000) || null,
      raw: {
        tag_name: rel.tag_name,
        prerelease: Boolean(rel.prerelease),
        draft: Boolean(rel.draft),
        assets_count: Array.isArray(rel.assets) ? rel.assets.length : 0,
      },
    })),
  };
}

module.exports = {
  site: 'github',
  title: 'GitHub',
  description: 'Read GitHub repositories, README, issues/PRs, releases, and search repositories via public REST API.',
  strategy: 'public',
  domains: ['github.com'],
  routePriority: 20,
  sourceAttribution: 'Adapted from Agent-Reach (MIT) & OpenCLI (Apache-2.0)',
  canHandle(url) {
    if (!hostMatches(url, 'github.com')) return false;
    try {
      parseGitHubTarget(url);
      return true;
    } catch {
      return false;
    }
  },
  async handleUrl(url, ctx) {
    const parsed = parseGitHubTarget(url);
    if ((parsed.section === 'issues' || parsed.section === 'pull') && parsed.number) {
      return { ...(await fetchIssueDetail(parsed.owner, parsed.repo, parsed.number, ctx)), command: 'issue' };
    }
    if (parsed.section === 'issues') {
      return { ...(await fetchIssuesList(parsed.owner, parsed.repo, { limit: 10 }, ctx)), command: 'issues' };
    }
    if (parsed.section === 'releases') {
      return { ...(await fetchReleases(parsed.owner, parsed.repo, 10, ctx)), command: 'releases' };
    }
    return { ...(await fetchRepoSummary(parsed.owner, parsed.repo, ctx, true)), command: 'repo' };
  },
  commands: [
    {
      name: 'repo',
      description: 'Read repository metadata and README summary',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'target', type: 'string', required: true, help: 'owner/repo or github.com URL' },
        { name: 'readme', type: 'boolean', default: true, help: 'Include README content' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run github repo --target openai/openai-cookbook',
      async run(args, ctx) {
        const parsed = parseGitHubTarget(args.target);
        return fetchRepoSummary(parsed.owner, parsed.repo, ctx, args.readme !== false);
      },
    },
    {
      name: 'issues',
      description: 'List repository issues or read a specific issue/PR with comments',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'target', type: 'string', required: true, help: 'owner/repo or issue/PR URL' },
        { name: 'number', type: 'int', required: false, help: 'Optional issue/PR number' },
        { name: 'state', type: 'string', default: 'open', choices: ['open', 'closed', 'all'], help: 'Filter state when listing' },
        { name: 'limit', type: 'int', default: 10, help: 'Max items when listing (1-50)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const parsed = parseGitHubTarget(args.target);
        const issueNo = args.number || parsed.number;
        if (issueNo) return fetchIssueDetail(parsed.owner, parsed.repo, issueNo, ctx);
        return fetchIssuesList(parsed.owner, parsed.repo, { state: args.state, limit: args.limit }, ctx);
      },
    },
    {
      name: 'releases',
      description: 'Read recent repository releases and release notes',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'target', type: 'string', required: true, help: 'owner/repo or github.com URL' },
        { name: 'limit', type: 'int', default: 10, help: 'Max releases (1-30)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const parsed = parseGitHubTarget(args.target);
        return fetchReleases(parsed.owner, parsed.repo, args.limit, ctx);
      },
    },
    {
      name: 'search',
      description: 'Search public GitHub repositories',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: true, help: 'Search keywords' },
        { name: 'limit', type: 'int', default: 5, help: 'Max results (1-30)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const capped = Math.max(1, Math.min(30, Number(args.limit) || 5));
        const url = `${GITHUB_API}/search/repositories?q=${encodeURIComponent(args.query)}&per_page=${capped}`;
        const res = await ctx.http.fetchJson(url, { headers: authHeaders(ctx.env) });
        const rows = Array.isArray(res.data?.items) ? res.data.items : [];
        return {
          backend: 'github-api',
          items: rows.slice(0, capped).map((r) => mapRepoItem(r, null)),
        };
      },
    },
  ],
};
