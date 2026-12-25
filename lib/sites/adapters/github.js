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

function hasAuthToken(env) {
  const token = env?.GH_TOKEN || env?.GITHUB_TOKEN;
  return Boolean(token && String(token).trim());
}

function readRateLimit(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const remaining = headers.get('x-ratelimit-remaining');
  const limit = headers.get('x-ratelimit-limit');
  const reset = headers.get('x-ratelimit-reset');
  if (remaining === null && limit === null && reset === null) return null;
  const resetEpoch = reset !== null && Number.isFinite(Number(reset)) ? Number(reset) : null;
  return {
    remaining: remaining !== null && Number.isFinite(Number(remaining)) ? Number(remaining) : null,
    limit: limit !== null && Number.isFinite(Number(limit)) ? Number(limit) : null,
    reset_at: resetEpoch ? new Date(resetEpoch * 1000).toISOString().replace('.000Z', 'Z') : null,
  };
}

function daysSinceIso(isoString, nowMs = Date.now()) {
  if (!isoString) return null;
  const ms = Date.parse(isoString);
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((nowMs - ms) / 86400000));
}

function buildHealthReport({ repo, commits, releases, openIssues, readme, authenticated, rateLimit }) {
  const daysSincePush = daysSinceIso(repo.pushed_at);
  const latestCommitDate = commits[0]?.date || repo.pushed_at || null;
  const daysSinceCommit = daysSinceIso(latestCommitDate);
  const latestRelease = releases[0] || null;
  const openPrSamples = openIssues.filter((i) => i.is_pull_request).length;
  const openIssueSamples = openIssues.length - openPrSamples;
  const license = repo.license?.spdx_id && repo.license.spdx_id !== 'NOASSERTION' ? repo.license.spdx_id : (repo.license?.spdx_id || null);

  let score = 0;
  const signals = [];
  if (!repo.archived && !repo.disabled) {
    score += 20;
    signals.push('not_archived');
  } else {
    signals.push('archived_or_disabled');
  }
  if (license) {
    score += 20;
    signals.push(`license:${license}`);
  }
  if (daysSinceCommit !== null && daysSinceCommit <= 30) {
    score += 25;
    signals.push('fresh_commit_30d');
  } else if (daysSinceCommit !== null && daysSinceCommit <= 180) {
    score += 15;
    signals.push('active_commit_180d');
  } else if (daysSinceCommit !== null) {
    score += 5;
    signals.push('stale_commit_180d_plus');
  }
  if (releases.length > 0) {
    score += 15;
    signals.push('has_releases');
  }
  if (repo.description && String(repo.description).trim().length >= 8) {
    score += 10;
    signals.push('has_description');
  }
  if ((repo.stargazers_count ?? 0) >= 100) {
    score += 10;
    signals.push('community_traction_100plus');
  } else if ((repo.stargazers_count ?? 0) >= 10) {
    score += 5;
    signals.push('community_traction_10plus');
  }
  const grade = score >= 85 ? 'A' : (score >= 70 ? 'B' : (score >= 50 ? 'C' : 'D'));

  const lines = [
    `# GitHub Health: ${repo.full_name || repo.name}`,
    '',
    `- Grade: **${grade}** (${score}/100)`,
    `- Stars / Forks / Watchers: ${repo.stargazers_count ?? 0} / ${repo.forks_count ?? 0} / ${repo.subscribers_count ?? repo.watchers_count ?? 0}`,
    `- License: ${license || 'None'} | Default branch: \`${repo.default_branch || 'n/a'}\` | Language: ${repo.language || 'n/a'}`,
    `- Status: ${repo.archived ? 'Archived' : 'Active'} | Open issues/PRs (GitHub total): ${repo.open_issues_count ?? 0} (sampled: ${openIssueSamples} issues, ${openPrSamples} PRs)`,
    `- Last push: ${repo.pushed_at || 'n/a'}${daysSincePush !== null ? ` (${daysSincePush}d ago)` : ''}`,
    `- Latest release: ${latestRelease ? `${latestRelease.tag_name} (${latestRelease.published_at || 'n/d'})` : 'None'}`,
    `- Auth mode: ${authenticated ? 'GITHUB_TOKEN/GH_TOKEN env' : 'unauthenticated (60 req/hr limit)'}`,
  ];
  if (commits.length) {
    lines.push('', '## Recent Commits', '');
    for (const c of commits) {
      lines.push(`- \`${c.sha}\` ${c.message} — ${c.author || 'unknown'} (${c.date ? c.date.slice(0, 10) : 'n/d'})`);
    }
  }
  if (releases.length) {
    lines.push('', '## Recent Releases', '');
    for (const r of releases) {
      lines.push(`- **${r.tag_name}**${r.prerelease ? ' (prerelease)' : ''} — ${r.published_at ? r.published_at.slice(0, 10) : 'n/d'}`);
    }
  }
  if (openIssues.length) {
    lines.push('', '## Recent Open Issues / PRs', '');
    for (const i of openIssues) {
      lines.push(`- #${i.number} [${i.is_pull_request ? 'PR' : 'Issue'}] ${i.title} (comments: ${i.comments_count})`);
    }
  }
  if (readme) {
    lines.push('', '## README Excerpt', '', readme.slice(0, 1200));
  }
  return {
    score,
    grade,
    signals,
    days_since_push: daysSincePush,
    days_since_commit: daysSinceCommit,
    license,
    latest_release: latestRelease,
    sampled_open_issues: openIssueSamples,
    sampled_open_prs: openPrSamples,
    authenticated,
    rate_limit: rateLimit,
    markdown: lines.join('\n').trim(),
  };
}

async function fetchRepoHealth(owner, repo, opts, ctx) {
  const headers = authHeaders(ctx.env);
  const authenticated = hasAuthToken(ctx.env);
  const base = `${GITHUB_API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const commitsLimit = Math.max(1, Math.min(20, Number(opts.commitsLimit) || 5));
  const releasesLimit = Math.max(1, Math.min(20, Number(opts.releasesLimit) || 5));
  const issuesLimit = Math.max(1, Math.min(20, Number(opts.issuesLimit) || 5));

  const infoRes = await ctx.http.fetchJson(base, { headers });
  let rateLimit = readRateLimit(infoRes.headers);
  const warnings = [];

  const optionalJson = async (label, url) => {
    try {
      const res = await ctx.http.fetchJson(url, { headers });
      const rl = readRateLimit(res.headers);
      if (rl) rateLimit = rl;
      return Array.isArray(res.data) ? res.data : [];
    } catch (err) {
      if (err?.code === ERROR_CODES.RATE_LIMITED || err?.code === ERROR_CODES.NEED_LOGIN || err?.code === ERROR_CODES.SSRF_BLOCKED) {
        throw err;
      }
      warnings.push(`${label}:${err?.code || 'ERR'}`);
      return [];
    }
  };

  const [rawCommits, rawReleases, rawIssues] = await Promise.all([
    optionalJson('commits', `${base}/commits?per_page=${commitsLimit}`),
    optionalJson('releases', `${base}/releases?per_page=${releasesLimit}`),
    optionalJson('issues', `${base}/issues?state=open&sort=updated&direction=desc&per_page=${issuesLimit}`),
  ]);

  let readme = null;
  if (opts.includeReadme) {
    try {
      const readmeRes = await ctx.http.fetchPublic(`${base}/readme`, { headers: authHeaders(ctx.env, 'application/vnd.github.raw') });
      readme = readmeRes.text.slice(0, MAX_README_CHARS);
    } catch (err) {
      if (err?.code === ERROR_CODES.RATE_LIMITED || err?.code === ERROR_CODES.NEED_LOGIN) throw err;
      if (err?.code !== ERROR_CODES.NOT_FOUND) warnings.push(`readme:${err?.code || 'ERR'}`);
    }
  }

  const commits = rawCommits.slice(0, commitsLimit).map((c) => ({
    sha: String(c?.sha || '').slice(0, 7),
    message: String(c?.commit?.message || '').split(/\r?\n/)[0].slice(0, 120),
    author: c?.commit?.author?.name || c?.author?.login || null,
    date: c?.commit?.author?.date || c?.commit?.committer?.date || null,
    url: c?.html_url || null,
  }));
  const releases = rawReleases.slice(0, releasesLimit).map((r) => ({
    tag_name: r?.tag_name || r?.name || null,
    name: r?.name || r?.tag_name || null,
    prerelease: Boolean(r?.prerelease),
    draft: Boolean(r?.draft),
    published_at: r?.published_at || r?.created_at || null,
    url: r?.html_url || null,
    assets_count: Array.isArray(r?.assets) ? r.assets.length : 0,
  }));
  const openIssues = rawIssues.slice(0, issuesLimit).map((i) => ({
    number: i?.number,
    title: i?.title || null,
    is_pull_request: Boolean(i?.pull_request),
    comments_count: i?.comments ?? 0,
    updated_at: i?.updated_at || i?.created_at || null,
    url: i?.html_url || null,
  }));

  const report = buildHealthReport({
    repo: infoRes.data,
    commits,
    releases,
    openIssues,
    readme,
    authenticated,
    rateLimit,
  });

  return {
    backend: 'github-api',
    items: [
      makeItem({
        title: `${infoRes.data.full_name || `${owner}/${repo}`} [health: ${report.grade} ${report.score}/100]`,
        url: infoRes.data.html_url || `https://github.com/${owner}/${repo}`,
        author: infoRes.data.owner?.login || owner,
        publishedAt: infoRes.data.pushed_at || infoRes.data.created_at || null,
        text: report.markdown,
        raw: {
          source: 'github',
          stars: infoRes.data.stargazers_count ?? null,
          forks: infoRes.data.forks_count ?? null,
          open_issues_count: infoRes.data.open_issues_count ?? null,
          archived: Boolean(infoRes.data.archived),
          default_branch: infoRes.data.default_branch || null,
          language: infoRes.data.language || null,
          license: report.license,
          health: {
            score: report.score,
            grade: report.grade,
            signals: report.signals,
            days_since_push: report.days_since_push,
            days_since_commit: report.days_since_commit,
            sampled_open_issues: report.sampled_open_issues,
            sampled_open_prs: report.sampled_open_prs,
          },
          recent_commits: commits,
          recent_releases: releases,
          recent_open_issues: openIssues,
          authenticated,
          rate_limit: rateLimit,
          ...(warnings.length ? { warnings } : {}),
        },
      }),
    ],
    meta: {
      authenticated,
      rate_limit: rateLimit,
      health_grade: report.grade,
      health_score: report.score,
      ...(warnings.length ? { warnings } : {}),
    },
  };
}

function buildDeepSearchQuery(args) {
  const parts = [String(args.query || '').trim()];
  if (args.language) parts.push(`language:${String(args.language).trim()}`);
  if (args.topic) parts.push(`topic:${String(args.topic).trim()}`);
  if (args.license) parts.push(`license:${String(args.license).trim()}`);
  if (args.minStars !== undefined && args.minStars !== null && args.minStars !== '') {
    const min = Number(args.minStars);
    if (!Number.isInteger(min) || min < 0) {
      throw siteFail(ERROR_CODES.BAD_INPUT, 'minStars must be a non-negative integer');
    }
    parts.push(`stars:>=${min}`);
  }
  if (args.pushedAfter) {
    const dt = String(args.pushedAfter).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dt)) {
      throw siteFail(ERROR_CODES.BAD_INPUT, 'pushedAfter must use YYYY-MM-DD format');
    }
    parts.push(`pushed:>=${dt}`);
  }
  if (args.excludeArchived) {
    parts.push('archived:false');
  }
  return parts.filter(Boolean).join(' ');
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
      name: 'health',
      description: 'Run a repository health checkup (stars, license, recent commits, releases, open issues/PRs, deterministic grade & Markdown report)',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'target', type: 'string', required: true, help: 'owner/repo or github.com URL' },
        { name: 'commitsLimit', type: 'int', default: 5, help: 'Recent commits sample (1-20)' },
        { name: 'releasesLimit', type: 'int', default: 5, help: 'Recent releases sample (1-20)' },
        { name: 'issuesLimit', type: 'int', default: 5, help: 'Recent open issues/PRs sample (1-20)' },
        { name: 'includeReadme', type: 'boolean', default: false, help: 'Include truncated README excerpt' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      example: 'node cli/agent.cjs site run github health --target linxi27667/agent-pilot',
      async run(args, ctx) {
        const parsed = parseGitHubTarget(args.target);
        return fetchRepoHealth(parsed.owner, parsed.repo, {
          commitsLimit: args.commitsLimit,
          releasesLimit: args.releasesLimit,
          issuesLimit: args.issuesLimit,
          includeReadme: Boolean(args.includeReadme),
        }, ctx);
      },
    },
    {
      name: 'search',
      description: 'Deep-search public GitHub repositories (supports sort, order, language, minStars, topic, license, pushedAfter, excludeArchived)',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'query', type: 'string', required: true, help: 'Search keywords' },
        { name: 'limit', type: 'int', default: 5, help: 'Max results (1-30)' },
        { name: 'sort', type: 'string', required: false, choices: ['stars', 'forks', 'updated', 'help-wanted-issues'], help: 'Sort field (omit for best match)' },
        { name: 'order', type: 'string', default: 'desc', choices: ['desc', 'asc'], help: 'Sort direction' },
        { name: 'language', type: 'string', required: false, help: 'Language qualifier (e.g. javascript, rust, c)' },
        { name: 'minStars', type: 'int', required: false, help: 'Minimum stars filter' },
        { name: 'topic', type: 'string', required: false, help: 'Topic qualifier' },
        { name: 'license', type: 'string', required: false, help: 'SPDX license qualifier (e.g. mit, apache-2.0)' },
        { name: 'pushedAfter', type: 'string', required: false, help: 'Filter repos pushed on/after YYYY-MM-DD' },
        { name: 'excludeArchived', type: 'boolean', default: false, help: 'Exclude archived repositories' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const capped = Math.max(1, Math.min(30, Number(args.limit) || 5));
        const q = buildDeepSearchQuery(args);
        const qs = new URLSearchParams({ q, per_page: String(capped) });
        if (args.sort) {
          qs.set('sort', args.sort);
          qs.set('order', args.order || 'desc');
        }
        const url = `${GITHUB_API}/search/repositories?${qs.toString()}`;
        const res = await ctx.http.fetchJson(url, { headers: authHeaders(ctx.env) });
        const rows = Array.isArray(res.data?.items) ? res.data.items : [];
        return {
          backend: 'github-api',
          items: rows.slice(0, capped).map((r) => mapRepoItem(r, null)),
          meta: {
            query_effective: q,
            total_count: res.data?.total_count ?? rows.length,
            authenticated: hasAuthToken(ctx.env),
            rate_limit: readRateLimit(res.headers),
          },
        };
      },
    },
  ],
};
