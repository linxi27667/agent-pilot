'use strict';

/**
 * V2EX public read-only JSON API adapter.
 *
 * Adapted from Agent-Reach (`agent_reach/channels/v2ex.py`, MIT License,
 * Copyright (c) 2025 Agent Eyes).
 */

const { ERROR_CODES, makeItem, unixToIso, siteFail } = require('../errors');
const { hostMatches } = require('../urlSafety');

const V2EX_API = 'https://www.v2ex.com/api';

function parseTopicId(target) {
  const s = String(target || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?v2ex\.com\/t\/(\d+)/i);
  if (m) return Number(m[1]);
  throw siteFail(ERROR_CODES.BAD_INPUT, 'Target must be a V2EX topic ID or https://www.v2ex.com/t/<id> link');
}

function mapTopic(topic, overrideText = null, rawOverride = null) {
  return makeItem({
    title: topic.title || null,
    url: topic.url || (topic.id ? `https://www.v2ex.com/t/${topic.id}` : null),
    author: topic.member?.username || null,
    publishedAt: unixToIso(topic.created),
    text: overrideText !== null ? overrideText : (topic.content || null),
    raw: rawOverride !== null ? rawOverride : {
      id: topic.id,
      node: topic.node?.name || null,
      replies: topic.replies ?? 0,
    },
  });
}

async function fetchTopicWithReplies(target, ctx) {
  const id = parseTopicId(target);
  const topicRes = await ctx.http.fetchJson(`${V2EX_API}/topics/show.json?id=${encodeURIComponent(id)}`);
  const topic = Array.isArray(topicRes.data) ? topicRes.data[0] : topicRes.data;
  if (!topic || !topic.id) {
    throw siteFail(ERROR_CODES.NOT_FOUND, `V2EX topic ${id} not found`);
  }
  const repliesRes = await ctx.http.fetchJson(`${V2EX_API}/replies/show.json?topic_id=${encodeURIComponent(id)}&page=1`);
  const replies = Array.isArray(repliesRes.data) ? repliesRes.data : [];
  const lines = [topic.content || ''];
  for (const r of replies) {
    lines.push(`\n@${r.member?.username || 'unknown'}: ${r.content || ''}`);
  }
  return {
    backend: 'v2ex-api',
    items: [
      mapTopic(topic, lines.join('\n').trim(), {
        id: topic.id,
        node: topic.node?.name || null,
        replies_count: replies.length,
      }),
    ],
  };
}

module.exports = {
  site: 'v2ex',
  title: 'V2EX',
  description: 'Read V2EX hot topics, node topics, topic discussions with replies, and member profiles.',
  strategy: 'public',
  domains: ['v2ex.com'],
  routePriority: 18,
  sourceAttribution: 'Adapted from Agent-Reach (MIT)',
  canHandle(url) {
    return hostMatches(url, 'v2ex.com') && /\/t\/\d+/i.test(url);
  },
  async handleUrl(url, ctx) {
    return { ...(await fetchTopicWithReplies(url, ctx)), command: 'topic' };
  },
  commands: [
    {
      name: 'hot',
      description: 'Today hot topics on V2EX',
      access: 'read',
      strategy: 'public',
      args: [{ name: 'limit', type: 'int', default: 10, help: 'Max topics (1-30)' }],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const capped = Math.max(1, Math.min(30, Number(args.limit) || 10));
        const res = await ctx.http.fetchJson(`${V2EX_API}/topics/hot.json`);
        const rows = Array.isArray(res.data) ? res.data : [];
        return { backend: 'v2ex-api', items: rows.slice(0, capped).map((t) => mapTopic(t)) };
      },
    },
    {
      name: 'node',
      description: 'Latest topics in a V2EX node',
      access: 'read',
      strategy: 'public',
      args: [
        { name: 'name', type: 'string', required: true, help: 'Node name (e.g. python, programmer, embedded)' },
        { name: 'limit', type: 'int', default: 10, help: 'Max topics (1-30)' },
      ],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const capped = Math.max(1, Math.min(30, Number(args.limit) || 10));
        const res = await ctx.http.fetchJson(`${V2EX_API}/topics/show.json?node_name=${encodeURIComponent(args.name)}&page=1`);
        if (!Array.isArray(res.data)) {
          throw siteFail(ERROR_CODES.NOT_FOUND, `V2EX node "${args.name}" not found`);
        }
        return { backend: 'v2ex-api', items: res.data.slice(0, capped).map((t) => mapTopic(t)) };
      },
    },
    {
      name: 'topic',
      description: 'Read a V2EX topic and its replies',
      access: 'read',
      strategy: 'public',
      args: [{ name: 'target', type: 'string', required: true, help: 'Topic ID or URL' }],
      columns: ['title', 'url', 'author', 'published_at'],
      run: (args, ctx) => fetchTopicWithReplies(args.target, ctx),
    },
    {
      name: 'user',
      description: 'Read a V2EX member profile',
      access: 'read',
      strategy: 'public',
      args: [{ name: 'username', type: 'string', required: true, help: 'V2EX username' }],
      columns: ['title', 'url', 'author', 'published_at'],
      async run(args, ctx) {
        const res = await ctx.http.fetchJson(`${V2EX_API}/members/show.json?username=${encodeURIComponent(args.username)}`);
        const u = res.data;
        if (!u || !u.id) {
          throw siteFail(ERROR_CODES.NOT_FOUND, `V2EX user "${args.username}" not found`);
        }
        return {
          backend: 'v2ex-api',
          items: [
            makeItem({
              title: u.username,
              url: u.url || `https://www.v2ex.com/member/${u.username}`,
              author: u.username,
              publishedAt: unixToIso(u.created),
              text: u.bio || null,
              raw: { id: u.id, website: u.website || null, tagline: u.tagline || null },
            }),
          ],
        };
      },
    },
  ],
};
